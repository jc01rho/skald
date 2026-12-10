import { Message } from '@aws-sdk/client-sqs'
import { processMemo } from '@/memoProcessingServer/processMemo'
import { SQS_DLQ_QUEUE_URL } from '@/settings'
import { MikroORM } from '@mikro-orm/core'
import { logger } from '@/lib/logger'
import * as Sentry from '@sentry/node'
import {
    changeMessageVisibility,
    deleteMessage,
    receiveMessages,
    publishMessage,
    SQS_VISIBILITY_TIMEOUT_SECONDS,
} from '@/lib/sqsClient'

interface MemoMessage {
    memo_uuid: string
}

/**
 * Keep extending the message visibility while it is being processed. Document extraction can run
 * for minutes, which is longer than the default visibility timeout; without the heartbeat the
 * message becomes visible again and a second worker processes it concurrently.
 */
function startVisibilityHeartbeat(message: Message): () => void {
    if (!message.ReceiptHandle) {
        return () => {}
    }

    const intervalMs = Math.max(1000, Math.floor((SQS_VISIBILITY_TIMEOUT_SECONDS * 1000) / 2))
    const timer = setInterval(() => {
        changeMessageVisibility(message).catch((error) => {
            logger.warn({ err: error, messageId: message.MessageId }, 'Failed to extend SQS message visibility')
        })
    }, intervalMs)
    timer.unref()

    return () => clearInterval(timer)
}

/**
 * Copy the message to the dead letter queue. Returns true only when the copy exists, so the
 * caller never deletes the original message before it has been preserved somewhere else.
 */
async function moveToDeadLetterQueue(message: Message): Promise<boolean> {
    if (!SQS_DLQ_QUEUE_URL) {
        logger.error(
            { messageId: message.MessageId },
            'SQS_DLQ_QUEUE_URL is not set, keeping message on the queue instead of losing it'
        )
        Sentry.captureException(new Error('SQS_DLQ_QUEUE_URL is not set, message could not be dead lettered'))
        return false
    }

    if (!message.Body) {
        logger.error({ messageId: message.MessageId }, 'Cannot dead letter a message without a body')
        return false
    }

    try {
        await publishMessage(message.Body, SQS_DLQ_QUEUE_URL)
        return true
    } catch (error) {
        logger.error(
            { err: error, messageId: message.MessageId },
            'Failed to publish message to the dead letter queue, keeping message on the queue'
        )
        Sentry.captureException(error)
        return false
    }
}

/**
 * Process a single SQS message
 */
export async function processMessage(orm: MikroORM, message: Message): Promise<void> {
    if (!message.Body) {
        // Nothing can be processed or dead lettered, so drop it instead of receiving it forever
        logger.error({ messageId: message.MessageId }, 'Message has no body, dropping it')
        Sentry.captureException(new Error(`SQS message ${message.MessageId} has no body`))
        if (message.ReceiptHandle) {
            try {
                await deleteMessage(message)
            } catch (error) {
                logger.error({ err: error, messageId: message.MessageId }, 'Failed to delete an empty message')
            }
        }
        return
    }

    const stopHeartbeat = startVisibilityHeartbeat(message)

    try {
        const em = orm.em.fork()
        const data: MemoMessage = JSON.parse(message.Body)

        await processMemo(em, data.memo_uuid)

        // Delete message from queue after successful processing
        if (message.ReceiptHandle) {
            try {
                await deleteMessage(message)
            } catch (error) {
                // Processing succeeded; the message will be redelivered and reprocessed.
                logger.error({ err: error, messageId: message.MessageId }, 'Failed to delete processed message')
            }
        }
    } catch (error) {
        logger.error({ err: error, messageId: message.MessageId }, 'Error processing message')
        Sentry.captureException(error)

        // Preserve the message in the DLQ first, then remove it from the main queue. When the copy
        // cannot be made the message stays on the queue (and is retried) instead of being lost.
        const movedToDlq = await moveToDeadLetterQueue(message)
        if (movedToDlq && message.ReceiptHandle) {
            try {
                await deleteMessage(message)
            } catch (deleteError) {
                logger.error(
                    { err: deleteError, messageId: message.MessageId },
                    'Message was dead lettered but could not be deleted from the main queue'
                )
            }
        }
    } finally {
        stopHeartbeat()
    }
}

/**
 * Poll SQS for messages and process them concurrently
 */
async function pollMessages(orm: MikroORM): Promise<void> {
    try {
        const response = await receiveMessages()

        if (response.Messages && response.Messages.length > 0) {
            logger.info({ messageCount: response.Messages.length }, 'Received messages from SQS')

            // Process all messages concurrently
            const results = await Promise.allSettled(
                response.Messages.map((message: Message) => processMessage(orm, message))
            )

            const failures = results.filter((result) => result.status === 'rejected')
            for (const failure of failures) {
                logger.error({ err: failure.reason }, 'SQS message processing failed')
            }

            logger.info(
                { messageCount: response.Messages.length, failureCount: failures.length },
                'Finished processing SQS message batch'
            )
        } else {
            logger.debug('No messages received, continuing to poll...')
        }
    } catch (error) {
        logger.error({ err: error }, 'Error polling SQS')
        // Wait a bit before retrying on error
        await new Promise((resolve) => setTimeout(resolve, 5000))
    }
}

/**
 * Start the SQS consumer loop
 */
export async function runSQSConsumer(orm: MikroORM): Promise<void> {
    // Continuous polling loop
    while (true) {
        await pollMessages(orm)
    }
}

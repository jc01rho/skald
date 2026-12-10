import * as amqplib from 'amqplib'
import { processMemo } from '@/memoProcessingServer/processMemo'
import {
    RABBITMQ_HOST,
    RABBITMQ_PORT,
    RABBITMQ_USER,
    RABBITMQ_PASSWORD,
    RABBITMQ_VHOST,
    RABBITMQ_QUEUE_NAME,
} from '../settings'
import { EntityManager, MikroORM } from '@mikro-orm/core'
import { logger } from '@/lib/logger'
import { isNonRetryableError } from '@/lib/errors'

interface MemoMessage {
    memo_uuid: string
}

/**
 * Maximum number of processing attempts for a transient failure before the message is dropped.
 * Without a bound, a message that always fails is requeued forever and, with prefetch(1),
 * blocks the whole queue.
 */
const MAX_PROCESSING_ATTEMPTS = (() => {
    const parsed = parseInt(process.env.RABBITMQ_MAX_PROCESSING_ATTEMPTS || '')
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 3
})()

/**
 * Optional dead letter queue. When unset, a message that exhausted its retries is discarded
 * (logged) instead of being requeued indefinitely.
 */
const RABBITMQ_DLQ_QUEUE_NAME = process.env.RABBITMQ_DLQ_QUEUE_NAME

let connection: any = null
let channel: any = null

/**
 * Error used for messages that can never be processed (malformed JSON, missing fields)
 */
class InvalidMemoMessageError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'InvalidMemoMessageError'
    }
}

/**
 * Initialize RabbitMQ connection and channel
 */
async function initRabbitMQ(): Promise<void> {
    const url = `amqp://${RABBITMQ_USER}:${RABBITMQ_PASSWORD}@${RABBITMQ_HOST}:${RABBITMQ_PORT}${RABBITMQ_VHOST}`

    connection = await amqplib.connect(url)
    logger.info({ rabbitMqHost: RABBITMQ_HOST, rabbitMqPort: RABBITMQ_PORT }, 'Connected to RabbitMQ')

    if (!connection) {
        throw new Error('Failed to create RabbitMQ connection')
    }

    // Confirm channel: the retry path needs to know whether a re-published message was accepted
    // by the broker before acknowledging the original
    channel = await connection.createConfirmChannel()

    if (!channel) {
        throw new Error('Failed to create RabbitMQ channel')
    }

    // Declare queue (idempotent operation)
    await channel.assertQueue(RABBITMQ_QUEUE_NAME, {
        durable: true,
    })

    logger.info({ queueName: RABBITMQ_QUEUE_NAME }, 'Queue is ready')

    // Set prefetch to process one message at a time
    await channel.prefetch(1)
}

/**
 * Parse and validate a memo message. Throws InvalidMemoMessageError for messages that can never
 * succeed, so they can be dropped instead of retried forever.
 */
function parseMemoMessage(content: Buffer): MemoMessage {
    let parsed: unknown
    try {
        parsed = JSON.parse(content.toString())
    } catch (error) {
        throw new InvalidMemoMessageError(`Malformed memo message: ${(error as Error).message}`)
    }

    const memoUuid = (parsed as MemoMessage | null)?.memo_uuid
    if (typeof memoUuid !== 'string' || memoUuid.length === 0) {
        throw new InvalidMemoMessageError('Memo message is missing memo_uuid')
    }

    return { memo_uuid: memoUuid }
}

/**
 * Number of times this message has already been (re)queued for retry.
 */
function getAttemptCount(msg: amqplib.ConsumeMessage): number {
    const headers = msg.properties?.headers || {}
    const retryCount = headers['x-retry-count']
    if (typeof retryCount === 'number' && retryCount >= 0) {
        return retryCount
    }

    // Fallback for messages that went through a broker-side dead letter exchange
    const xDeath = headers['x-death']
    if (Array.isArray(xDeath)) {
        return xDeath.reduce((total: number, entry: { count?: number }) => total + (Number(entry?.count) || 0), 0)
    }

    // A message the broker already redelivered has had at least one attempt (bounded fallback for
    // requeues that could not carry a retry counter)
    return msg.fields?.redelivered ? 1 : 0
}

/**
 * Re-publish the message with an incremented retry counter and acknowledge the original only once
 * the retry copy was accepted by the channel. RabbitMQ does not increment any header on plain
 * nack/requeue, so the counter has to be carried explicitly to bound retries.
 */
function requeueWithRetry(msg: amqplib.ConsumeMessage, nextAttempt: number): void {
    if (!channel) {
        return
    }

    const headers = {
        ...(msg.properties?.headers || {}),
        'x-retry-count': nextAttempt,
        'x-original-queue': RABBITMQ_QUEUE_NAME,
    }

    const requeueOriginal = (error: unknown) => {
        logger.error({ err: error }, 'Failed to requeue memo message, falling back to broker requeue')
        channel.nack(msg, false, true)
    }

    try {
        channel.sendToQueue(
            RABBITMQ_QUEUE_NAME,
            msg.content,
            {
                persistent: true,
                contentType: msg.properties?.contentType,
                messageId: msg.properties?.messageId,
                headers,
            },
            (error?: Error | null) => {
                if (error) {
                    requeueOriginal(error)
                    return
                }
                channel.ack(msg)
            }
        )
    } catch (error) {
        requeueOriginal(error)
    }
}

/**
 * Remove a permanently-bad message from the queue, preserving it in the dead letter queue when one
 * is configured.
 */
function discardMessage(msg: amqplib.ConsumeMessage): void {
    if (!channel) {
        return
    }

    if (!RABBITMQ_DLQ_QUEUE_NAME) {
        channel.ack(msg)
        return
    }

    // Acknowledge the original only after the broker confirmed the dead-letter copy; otherwise the
    // message stays unacknowledged and is redelivered when the channel closes, instead of being lost.
    const keepOriginal = (error: unknown) => {
        logger.error({ err: error }, 'Failed to publish message to the dead letter queue; keeping the original')
    }

    try {
        channel.sendToQueue(
            RABBITMQ_DLQ_QUEUE_NAME,
            msg.content,
            {
                persistent: true,
                contentType: msg.properties?.contentType,
                headers: msg.properties?.headers,
            },
            (error?: Error | null) => {
                if (error) {
                    keepOriginal(error)
                    return
                }
                channel.ack(msg)
            }
        )
    } catch (error) {
        keepOriginal(error)
    }
}

/**
 * Process a single RabbitMQ message
 */
export async function processMessage(em: EntityManager, msg: amqplib.ConsumeMessage): Promise<void> {
    let data: MemoMessage
    try {
        data = parseMemoMessage(msg.content)
    } catch (error) {
        // Poison pill: requeueing it would block the queue forever
        logger.error({ err: error }, 'Discarding invalid memo message without requeue')
        discardMessage(msg)
        return
    }

    try {
        logger.info({ memoUuid: data.memo_uuid }, 'Processing memo')

        await processMemo(em, data.memo_uuid)

        // Acknowledge the message after successful processing
        if (channel) {
            channel.ack(msg)
            logger.info({ memoUuid: data.memo_uuid }, 'Successfully processed and acknowledged memo')
        }
    } catch (error) {
        // Non-retryable errors (memo/project not found) should not be requeued
        if (isNonRetryableError(error)) {
            logger.warn({ err: error }, 'Non-retryable error, acknowledging message without requeue')
            discardMessage(msg)
            return
        }

        const attempt = getAttemptCount(msg) + 1

        if (attempt >= MAX_PROCESSING_ATTEMPTS) {
            logger.error(
                { err: error, memoUuid: data.memo_uuid, attempts: attempt },
                'Message exhausted its retries, discarding instead of requeueing forever'
            )
            discardMessage(msg)
            return
        }

        logger.error(
            { err: error, memoUuid: data.memo_uuid, attempt },
            'Error processing message, requeueing for retry'
        )

        requeueWithRetry(msg, attempt)
    }
}

/**
 * Start consuming messages from RabbitMQ
 */
export async function runRabbitMQConsumer(orm: MikroORM): Promise<void> {
    await initRabbitMQ()

    if (!channel) {
        throw new Error('Channel not initialized')
    }

    logger.info({ queueName: RABBITMQ_QUEUE_NAME }, 'Waiting for messages in queue')

    // Start consuming messages
    await channel.consume(
        RABBITMQ_QUEUE_NAME,
        async (msg: amqplib.ConsumeMessage | null) => {
            if (msg) {
                const em = orm.em.fork()
                await processMessage(em, msg)
            }
        },
        {
            noAck: false, // Manual acknowledgment
        }
    )

    // Handle connection errors
    if (connection) {
        connection.on('error', (err: Error) => {
            logger.error({ err }, 'RabbitMQ connection error')
            process.exit(1)
        })

        connection.on('close', () => {
            logger.info('RabbitMQ connection closed')
            process.exit(1)
        })
    }
}

export async function getMemoQueueReadyMessageCount(): Promise<number> {
    if (!channel) {
        throw new Error('Channel not initialized')
    }
    const { messageCount } = await channel.checkQueue(RABBITMQ_QUEUE_NAME)
    return messageCount
}

export async function publishMemoToQueue(memoUuid: string): Promise<void> {
    if (!channel) {
        throw new Error('Channel not initialized')
    }
    const message: MemoMessage = { memo_uuid: memoUuid }
    channel.sendToQueue(RABBITMQ_QUEUE_NAME, Buffer.from(JSON.stringify(message)), { persistent: true })
}

/**
 * Gracefully close RabbitMQ connection
 */
export async function closeRabbitMQ(): Promise<void> {
    try {
        if (channel) {
            await channel.close()
        }
        if (connection) {
            await connection.close()
        }
        logger.info('RabbitMQ connection closed gracefully')
    } catch (error) {
        logger.error({ err: error }, 'Error closing RabbitMQ connection')
    }
}

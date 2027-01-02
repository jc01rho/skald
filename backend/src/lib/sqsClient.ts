import {
    SQSClient,
    ReceiveMessageCommand,
    DeleteMessageCommand,
    ChangeMessageVisibilityCommand,
    Message,
    SendMessageCommand,
    SendMessageCommandOutput,
} from '@aws-sdk/client-sqs'
import { AWS_REGION, SQS_QUEUE_URL } from '@/settings'

const MAX_MESSAGES = 10
// SQS maximum long poll: an idle consumer waits on the receive call instead of polling every second.
const WAIT_TIME_SECONDS = 20

/**
 * Memo processing (document extraction + LLM calls) routinely runs longer than a minute,
 * so the default visibility timeout must be long enough to avoid a second delivery of the
 * same message while the first one is still being processed.
 */
export const SQS_VISIBILITY_TIMEOUT_SECONDS = (() => {
    const parsed = parseInt(process.env.SQS_VISIBILITY_TIMEOUT_SECONDS || '')
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 900
})()

let sqsClient: SQSClient | null = null

const initSQSClient = () => {
    if (sqsClient) {
        return sqsClient
    }

    // AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are automatically pulled from the environment
    sqsClient = new SQSClient({
        region: AWS_REGION,
    })

    return sqsClient
}

export const receiveMessagesForQueue = async (queueUrl: string | undefined) => {
    const _sqsClient = initSQSClient()
    if (!queueUrl) {
        throw new Error('Queue URL is required')
    }

    const command = new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: MAX_MESSAGES,
        WaitTimeSeconds: WAIT_TIME_SECONDS,
        VisibilityTimeout: SQS_VISIBILITY_TIMEOUT_SECONDS,
    })
    return await _sqsClient.send(command)
}

export const receiveMessages = async () => receiveMessagesForQueue(SQS_QUEUE_URL)

export const deleteMessage = async (message: Message, queueUrl: string = SQS_QUEUE_URL || '') => {
    const _sqsClient = initSQSClient()
    if (!queueUrl) {
        throw new Error('Queue URL is required')
    }

    await _sqsClient.send(
        new DeleteMessageCommand({
            QueueUrl: queueUrl,
            ReceiptHandle: message.ReceiptHandle,
        })
    )
}

/**
 * Extend the visibility timeout of an in-flight message (heartbeat) so a slow extraction is not
 * delivered to another consumer while it is still being processed.
 */
export const changeMessageVisibility = async (
    message: Message,
    visibilityTimeoutSeconds: number = SQS_VISIBILITY_TIMEOUT_SECONDS,
    queueUrl: string = SQS_QUEUE_URL || ''
) => {
    const _sqsClient = initSQSClient()
    if (!queueUrl) {
        throw new Error('Queue URL is required')
    }
    if (!message.ReceiptHandle) {
        return
    }

    await _sqsClient.send(
        new ChangeMessageVisibilityCommand({
            QueueUrl: queueUrl,
            ReceiptHandle: message.ReceiptHandle,
            VisibilityTimeout: visibilityTimeoutSeconds,
        })
    )
}

export const publishMessage = async (message: string, queueUrl: string): Promise<SendMessageCommandOutput> => {
    const _sqsClient = initSQSClient()

    const command = new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: message,
    })

    const response = await _sqsClient.send(command)

    return response
}

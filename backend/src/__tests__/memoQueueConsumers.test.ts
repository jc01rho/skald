import { Message } from '@aws-sdk/client-sqs'
import { MikroORM } from '@mikro-orm/core'
import * as amqplib from 'amqplib'

jest.mock('@/memoProcessingServer/processMemo', () => ({
    processMemo: jest.fn(),
}))

jest.mock('@/settings', () => ({
    ...jest.requireActual('@/settings'),
    SQS_DLQ_QUEUE_URL: 'https://sqs.example.com/memo-dlq',
}))

jest.mock('@/lib/sqsClient', () => ({
    SQS_VISIBILITY_TIMEOUT_SECONDS: 900,
    receiveMessages: jest.fn(),
    deleteMessage: jest.fn(),
    publishMessage: jest.fn(),
    changeMessageVisibility: jest.fn(),
}))

jest.mock('amqplib', () => ({
    connect: jest.fn(),
}))

import { processMemo } from '@/memoProcessingServer/processMemo'
import { deleteMessage, publishMessage, changeMessageVisibility } from '@/lib/sqsClient'
import { processMessage as processSqsMessage } from '@/memoProcessingServer/sqsConsumer'
import { runRabbitMQConsumer } from '@/memoProcessingServer/rabbitMqConsumer'
const processMemoMock = processMemo as jest.Mock
const deleteMessageMock = deleteMessage as jest.Mock
const publishMessageMock = publishMessage as jest.Mock
const changeMessageVisibilityMock = changeMessageVisibility as jest.Mock

const orm = { em: { fork: () => ({}) } } as unknown as MikroORM

const sqsMessage = (body: string): Message => ({
    MessageId: 'msg-1',
    ReceiptHandle: 'receipt-1',
    Body: body,
})

const flushPromises = async () => {
    await Promise.resolve()
    await Promise.resolve()
}

describe('SQS memo consumer', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        publishMessageMock.mockResolvedValue({})
        deleteMessageMock.mockResolvedValue(undefined)
        changeMessageVisibilityMock.mockResolvedValue(undefined)
    })

    it('deletes the message after successful processing', async () => {
        processMemoMock.mockResolvedValue(undefined)

        await processSqsMessage(orm, sqsMessage(JSON.stringify({ memo_uuid: 'memo-1' })))

        expect(processMemoMock).toHaveBeenCalledTimes(1)
        expect(deleteMessageMock).toHaveBeenCalledTimes(1)
        expect(publishMessageMock).not.toHaveBeenCalled()
    })

    it('deletes an empty message instead of receiving it forever', async () => {
        await processSqsMessage(orm, { MessageId: 'msg-empty', ReceiptHandle: 'receipt-empty' })

        expect(processMemoMock).not.toHaveBeenCalled()
        expect(deleteMessageMock).toHaveBeenCalledTimes(1)
        expect(publishMessageMock).not.toHaveBeenCalled()
    })

    it('keeps the message when the dead letter queue publish fails', async () => {
        processMemoMock.mockRejectedValue(new Error('extraction failed'))
        publishMessageMock.mockRejectedValue(new Error('dlq unavailable'))

        await processSqsMessage(orm, sqsMessage(JSON.stringify({ memo_uuid: 'memo-1' })))

        expect(publishMessageMock).toHaveBeenCalledTimes(1)
        expect(deleteMessageMock).not.toHaveBeenCalled()
    })

    it('deletes the message only after it was copied to the dead letter queue', async () => {
        const callOrder: string[] = []
        processMemoMock.mockRejectedValue(new Error('extraction failed'))
        publishMessageMock.mockImplementation(async () => {
            callOrder.push('publish')
            return {}
        })
        deleteMessageMock.mockImplementation(async () => {
            callOrder.push('delete')
        })

        await processSqsMessage(orm, sqsMessage(JSON.stringify({ memo_uuid: 'memo-1' })))

        expect(callOrder).toEqual(['publish', 'delete'])
    })

    it('extends the visibility timeout while the message is still being processed', async () => {
        jest.useFakeTimers()
        let finishProcessing: () => void = () => {}
        processMemoMock.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    finishProcessing = resolve
                })
        )

        try {
            const processing = processSqsMessage(orm, sqsMessage(JSON.stringify({ memo_uuid: 'memo-1' })))
            await flushPromises()

            expect(changeMessageVisibilityMock).not.toHaveBeenCalled()

            jest.advanceTimersByTime(450_000)
            await flushPromises()

            expect(changeMessageVisibilityMock).toHaveBeenCalledTimes(1)

            finishProcessing()
            await processing
            jest.advanceTimersByTime(450_000)
            await flushPromises()

            // Heartbeat stops once processing finishes
            expect(changeMessageVisibilityMock).toHaveBeenCalledTimes(1)
        } finally {
            jest.useRealTimers()
        }
    })
})

describe('RabbitMQ memo consumer', () => {
    let consumeHandler: (msg: amqplib.ConsumeMessage | null) => Promise<void>
    let connection: { createChannel: jest.Mock; createConfirmChannel: jest.Mock; on: jest.Mock }
    let channel: {
        assertQueue: jest.Mock
        prefetch: jest.Mock
        consume: jest.Mock
        ack: jest.Mock
        nack: jest.Mock
        sendToQueue: jest.Mock
        checkQueue: jest.Mock
        close: jest.Mock
    }

    const rabbitMessage = (content: string, headers: Record<string, unknown> = {}): amqplib.ConsumeMessage =>
        ({
            content: Buffer.from(content),
            properties: { headers, contentType: 'application/json' },
            fields: {},
        }) as unknown as amqplib.ConsumeMessage

    beforeAll(async () => {
        channel = {
            assertQueue: jest.fn().mockResolvedValue(undefined),
            prefetch: jest.fn().mockResolvedValue(undefined),
            consume: jest.fn(async (_queue: string, handler: (msg: amqplib.ConsumeMessage | null) => Promise<void>) => {
                consumeHandler = handler
                return { consumerTag: 'consumer-1' }
            }),
            ack: jest.fn(),
            nack: jest.fn(),
            sendToQueue: jest.fn(),
            checkQueue: jest.fn().mockResolvedValue({ messageCount: 0 }),
            close: jest.fn().mockResolvedValue(undefined),
        }

        connection = {
            createChannel: jest.fn().mockResolvedValue(channel),
            createConfirmChannel: jest.fn().mockResolvedValue(channel),
            on: jest.fn(),
        }
        ;(amqplib.connect as jest.Mock).mockResolvedValue(connection)

        await runRabbitMQConsumer(orm)
    })

    beforeEach(() => {
        jest.clearAllMocks()
        channel.sendToQueue.mockReset()
    })

    it('acknowledges a message that was processed successfully', async () => {
        processMemoMock.mockResolvedValue(undefined)

        await consumeHandler(rabbitMessage(JSON.stringify({ memo_uuid: 'memo-1' })))

        expect(processMemoMock).toHaveBeenCalledWith(expect.anything(), 'memo-1')
        expect(channel.ack).toHaveBeenCalledTimes(1)
        expect(channel.nack).not.toHaveBeenCalled()
    })

    it('drops a malformed message instead of requeueing it forever', async () => {
        await consumeHandler(rabbitMessage('{not json'))

        expect(processMemoMock).not.toHaveBeenCalled()
        expect(channel.nack).not.toHaveBeenCalled()
        expect(channel.sendToQueue).not.toHaveBeenCalled()
        expect(channel.ack).toHaveBeenCalledTimes(1)
    })

    it('drops a message without memo_uuid instead of requeueing it forever', async () => {
        await consumeHandler(rabbitMessage(JSON.stringify({})))

        expect(processMemoMock).not.toHaveBeenCalled()
        expect(channel.nack).not.toHaveBeenCalled()
        expect(channel.ack).toHaveBeenCalledTimes(1)
    })

    it('requeues a transient failure with an incremented retry counter', async () => {
        processMemoMock.mockRejectedValue(new Error('embedding endpoint unavailable'))
        channel.sendToQueue.mockImplementation((_queue: string, _content: Buffer, _options: any, cb: any) => {
            if (cb) cb(null)
        })

        await consumeHandler(rabbitMessage(JSON.stringify({ memo_uuid: 'memo-1' })))

        expect(channel.nack).not.toHaveBeenCalled()
        expect(channel.sendToQueue).toHaveBeenCalledTimes(1)
        expect(channel.sendToQueue.mock.calls[0][0]).toBe('process_memo')
        expect(channel.sendToQueue.mock.calls[0][2].headers['x-retry-count']).toBe(1)
        expect(channel.ack).toHaveBeenCalledTimes(1)
    })

    it('keeps the original message requeued when the retry copy cannot be published', async () => {
        processMemoMock.mockRejectedValue(new Error('embedding endpoint unavailable'))
        channel.sendToQueue.mockImplementation((_queue: string, _content: Buffer, _options: any, cb: any) => {
            if (cb) cb(new Error('channel closed'))
        })

        await consumeHandler(rabbitMessage(JSON.stringify({ memo_uuid: 'memo-1' })))

        expect(channel.ack).not.toHaveBeenCalled()
        expect(channel.nack).toHaveBeenCalledWith(expect.anything(), false, true)
    })

    it('keeps retrying a message the broker redelivered without a retry counter', async () => {
        processMemoMock.mockRejectedValue(new Error('embedding endpoint unavailable'))
        channel.sendToQueue.mockImplementation((_queue: string, _content: Buffer, _options: any, cb: any) => {
            if (cb) cb(null)
        })
        const redelivered = rabbitMessage(JSON.stringify({ memo_uuid: 'memo-1' }))
        ;(redelivered.fields as any).redelivered = true

        await consumeHandler(redelivered)

        expect(channel.nack).not.toHaveBeenCalled()
        expect(channel.sendToQueue.mock.calls[0][2].headers['x-retry-count']).toBe(2)
        expect(channel.ack).toHaveBeenCalledTimes(1)
    })

    it('stops retrying once the attempt budget is exhausted', async () => {
        processMemoMock.mockRejectedValue(new Error('embedding endpoint unavailable'))

        await consumeHandler(rabbitMessage(JSON.stringify({ memo_uuid: 'memo-1' }), { 'x-retry-count': 2 }))

        expect(channel.sendToQueue).not.toHaveBeenCalled()
        expect(channel.nack).not.toHaveBeenCalled()
        expect(channel.ack).toHaveBeenCalledTimes(1)
    })
})

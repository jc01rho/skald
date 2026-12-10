import { logger } from '@/lib/logger'
import { receiveMessagesForQueue } from '@/lib/sqsClient'
import { WikiCompilerService } from '@/services/wiki/wikiCompilerService'
import { LLMService } from '@/services/llmService'
import * as amqplib from 'amqplib'
import { createClient } from 'redis'

jest.mock('@/lib/logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), trace: jest.fn(), fatal: jest.fn() },
}))
jest.mock('@/lib/sqsClient', () => ({
    receiveMessagesForQueue: jest.fn(),
    deleteMessage: jest.fn(),
    publishMessage: jest.fn(),
}))
jest.mock('@/lib/wikiQueueClient', () => ({
    publishWikiRefresh: jest.fn(),
}))
jest.mock('@/services/llmService', () => ({
    LLMService: { invokeWithRetry: jest.fn() },
}))
jest.mock('amqplib', () => ({ connect: jest.fn() }))
jest.mock('redis', () => ({ createClient: jest.fn() }))

const mockLoggerError = logger.error as jest.Mock
const mockReceive = receiveMessagesForQueue as jest.Mock
const mockInvoke = LLMService.invokeWithRetry as jest.Mock
const mockProcessPendingRefreshes = jest.spyOn(WikiCompilerService, 'processPendingRefreshes')

function makeForkStub() {
    return { em: { fork: jest.fn().mockReturnValue({}) } } as any
}

describe('wiki queue resilience', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        mockProcessPendingRefreshes.mockReset()
        mockProcessPendingRefreshes.mockResolvedValue(undefined)
    })

    describe('SQS consumer loop', () => {
        const { runWikiSQSConsumer } = require('@/wikiProcessingServer/sqsConsumer')

        it('logs the receive error, backs off, and keeps polling', async () => {
            jest.useFakeTimers()
            mockReceive
                .mockRejectedValueOnce(new Error('sqs unavailable'))
                .mockResolvedValueOnce({ Messages: [] })
                // Third call never settles so the infinite loop parks here for the test.
                .mockImplementationOnce(() => new Promise(() => undefined))

            void runWikiSQSConsumer(makeForkStub())

            await jest.advanceTimersByTimeAsync(5000)

            expect(mockLoggerError).toHaveBeenCalledTimes(1)
            expect(mockLoggerError.mock.calls[0][0]).toMatchObject({ err: new Error('sqs unavailable') })
            expect(mockReceive).toHaveBeenCalledTimes(3)
            jest.useRealTimers()
        })
    })

    describe('RabbitMQ consumer poison pill', () => {
        const { runWikiRabbitMQConsumer } = require('@/wikiProcessingServer/rabbitMqConsumer')

        function makeChannel() {
            const channel: any = {
                assertQueue: jest.fn().mockResolvedValue(undefined),
                prefetch: jest.fn().mockResolvedValue(undefined),
                consume: jest.fn().mockResolvedValue(undefined),
                ack: jest.fn(),
                nack: jest.fn(),
                close: jest.fn().mockResolvedValue(undefined),
            }
            return channel
        }

        it('drops a malformed message without requeueing and without throwing', async () => {
            const channel = makeChannel()
            ;(amqplib.connect as jest.Mock).mockResolvedValue({
                createChannel: jest.fn().mockResolvedValue(channel),
                close: jest.fn().mockResolvedValue(undefined),
            })

            await runWikiRabbitMQConsumer(makeForkStub())
            const handler = channel.consume.mock.calls[0][1]
            const msg = { content: Buffer.from('{not json') }

            await expect(handler(msg)).resolves.toBeUndefined()

            expect(channel.nack).toHaveBeenCalledWith(msg, false, false)
            expect(channel.ack).not.toHaveBeenCalled()
            expect(mockProcessPendingRefreshes).not.toHaveBeenCalled()
            expect(mockLoggerError).toHaveBeenCalledTimes(1)
        })

        it('still requeues when processing itself fails', async () => {
            const channel = makeChannel()
            ;(amqplib.connect as jest.Mock).mockResolvedValue({
                createChannel: jest.fn().mockResolvedValue(channel),
                close: jest.fn().mockResolvedValue(undefined),
            })
            mockProcessPendingRefreshes.mockRejectedValueOnce(new Error('db down'))

            await runWikiRabbitMQConsumer(makeForkStub())
            const handler = channel.consume.mock.calls[0][1]
            const msg = { content: Buffer.from(JSON.stringify({ project_uuid: 'project-1', reason: 'memo_refresh' })) }

            await handler(msg)

            expect(mockProcessPendingRefreshes).toHaveBeenCalledWith(expect.anything(), undefined, 'project-1')
            expect(channel.nack).toHaveBeenCalledWith(msg, false, true)
            expect(channel.ack).not.toHaveBeenCalled()
            expect(channel.ack).not.toHaveBeenCalled()
        })
    })

    describe('Redis subscriber', () => {
        const { runWikiRedisConsumer } = require('@/wikiProcessingServer/redisConsumer')

        it('logs and skips a malformed message instead of crashing, and processes valid ones', async () => {
            const subscriber: any = {
                connect: jest.fn().mockResolvedValue(undefined),
                subscribe: jest.fn().mockResolvedValue(undefined),
            }
            ;(createClient as jest.Mock).mockReturnValue(subscriber)

            await runWikiRedisConsumer(makeForkStub())
            const handler = subscriber.subscribe.mock.calls[0][1]

            await expect(handler('not json at all')).resolves.toBeUndefined()
            expect(mockLoggerError).toHaveBeenCalledTimes(1)
            expect(mockProcessPendingRefreshes).not.toHaveBeenCalled()

            await handler(JSON.stringify({ project_uuid: 'project-1', reason: 'memo_refresh' }))
            expect(mockProcessPendingRefreshes).toHaveBeenCalledTimes(1)
            expect(mockProcessPendingRefreshes).toHaveBeenCalledWith(expect.anything(), undefined, 'project-1')
        })
    })

    describe('wiki compile JSON parse failure', () => {
        function makeEm(attempts?: number) {
            const request: any = {
                uuid: 'request-1',
                trigger: 'memo_created',
                status: 'claimed',
                claim_token: 'token-1',
                claimed_at: new Date(),
                metadata: attempts === undefined ? {} : { compileAttempts: attempts },
                project: { uuid: 'project-1', name: 'Project One' },
                raw_source_document: {
                    uuid: 'doc-1',
                    title: 'Doc One',
                    source_type: 'memo',
                    metadata: {},
                    external_reference: null,
                },
            }
            const em: any = {
                findOne: jest.fn(async (entity: any) => {
                    const name = entity?.name
                    if (name === 'WikiRefreshRequest') {
                        return request
                    }
                    if (name === 'RawSourceContent') {
                        return { content: 'source body' }
                    }
                    return null
                }),
                find: jest.fn().mockResolvedValue([]),
                create: jest.fn((_entity: any, data: any) => ({ ...data })),
                persist: jest.fn(),
                flush: jest.fn().mockResolvedValue(undefined),
                getConnection: jest.fn().mockReturnValue({
                    execute: jest.fn().mockResolvedValue([{ uuid: 'request-1' }]),
                }),
            }
            return { em, request }
        }

        it('re-parks the request as pending (retryable) instead of leaving it stuck', async () => {
            const { em, request } = makeEm()
            mockInvoke.mockResolvedValueOnce({ content: '{"pages": [ {"slug": ' })

            await WikiCompilerService.processRefreshRequest({ fork: () => em } as any, 'request-1')

            expect(request.status).toBe('pending')
            expect(request.metadata.compileAttempts).toBe(1)
            expect(request.error_message).toContain('Malformed wiki compile JSON')
            expect(request.claim_token).toBeNull()
        })

        it('marks the request failed once the retry budget is exhausted', async () => {
            const { em, request } = makeEm(2)
            mockInvoke.mockResolvedValueOnce({ content: 'still not json' })

            await WikiCompilerService.processRefreshRequest({ fork: () => em } as any, 'request-1')

            expect(request.status).toBe('failed')
            expect(request.metadata.compileAttempts).toBe(3)
            expect(request.process_completed_at).toBeInstanceOf(Date)
        })
    })
    describe('atomic refresh-request claim', () => {
        beforeEach(() => {
            jest.spyOn(WikiCompilerService, 'isEnabled').mockReturnValue(true)
            jest.spyOn(WikiCompilerService, 'cleanupStaleRequests').mockResolvedValue(0)
        })

        it('claims with one locking UPDATE and returns only the rows that statement returned', async () => {
            const execute = jest
                .fn()
                .mockResolvedValueOnce([
                    { uuid: 'req-1', raw_source_document_id: 'doc-1' },
                    { uuid: 'req-2', raw_source_document_id: 'doc-1' },
                    { uuid: 'req-3', raw_source_document_id: 'doc-2' },
                ])
                .mockResolvedValueOnce([])
            const em: any = { fork: () => ({ getConnection: () => ({ execute }) }) }

            const claimed = await WikiCompilerService.claimProjectBatch(em, 'project-1', 5)

            expect(claimed).toEqual(['req-1', 'req-3'])
            const [claimSql, claimParams] = execute.mock.calls[0]
            expect(claimSql).toContain('FOR UPDATE SKIP LOCKED')
            expect(claimSql).toContain("WHERE r.uuid = c.uuid")
            expect(claimSql).toContain("AND r.status = 'pending'")
            expect(claimParams.slice(0, 2)).toEqual(['project-1', 5])
            const claimToken = claimParams[2]
            expect(typeof claimToken).toBe('string')

            // The duplicate for doc-1 is completed only if this worker still owns it.
            const [supersedeSql, supersedeParams] = execute.mock.calls[1]
            expect(supersedeSql).toContain('AND claim_token = ?')
            expect(supersedeParams).toEqual(['req-2', claimToken])
        })

        it('claims nothing when another worker already took every pending row', async () => {
            const execute = jest.fn().mockResolvedValueOnce([])
            const em: any = { fork: () => ({ getConnection: () => ({ execute }) }) }

            await expect(WikiCompilerService.claimProjectBatch(em, 'project-1', 5)).resolves.toEqual([])
            expect(execute).toHaveBeenCalledTimes(1)
        })

        it('does not compile a request whose status transition lost the race', async () => {
            const request: any = {
                uuid: 'request-1',
                status: 'claimed',
                claim_token: 'token-of-other-worker',
                metadata: {},
                project: { uuid: 'project-1', name: 'Project One' },
                raw_source_document: { uuid: 'doc-1', title: 'Doc One', source_type: 'memo', metadata: {} },
            }
            const execute = jest.fn().mockResolvedValue([])
            const em: any = {
                findOne: jest.fn(async () => request),
                find: jest.fn().mockResolvedValue([]),
                persist: jest.fn(),
                flush: jest.fn(),
                getConnection: () => ({ execute }),
            }

            await WikiCompilerService.processRefreshRequest({ fork: () => em } as any, 'request-1')

            const [transitionSql, transitionParams] = execute.mock.calls[0]
            expect(transitionSql).toContain("AND status IN ('pending', 'claimed')")
            expect(transitionSql).toContain('AND (claim_token IS NULL OR claim_token = ?)')
            expect(transitionParams).toEqual(['token-of-other-worker', 'request-1', 'token-of-other-worker'])
            expect(mockInvoke).not.toHaveBeenCalled()
            expect(em.flush).not.toHaveBeenCalled()
        })
    })
})

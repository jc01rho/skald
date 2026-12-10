import { Request, Response } from 'express'
import { updateMemo } from '../api/memo'
import { DI } from '../di'
import { sha256 } from '../lib/hashUtils'
import { sendMemoForAsyncProcessing } from '../lib/createMemoUtils'

jest.mock('../lib/logger', () => ({
    logger: {
        error: jest.fn(),
        warn: jest.fn(),
        info: jest.fn(),
        debug: jest.fn(),
    },
}))

jest.mock('../lib/createMemoUtils', () => {
    const actual = jest.requireActual('../lib/createMemoUtils')
    return {
        ...actual,
        sendMemoForAsyncProcessing: jest.fn(),
    }
})

const mockSendMemoForAsyncProcessing = sendMemoForAsyncProcessing as jest.MockedFunction<
    typeof sendMemoForAsyncProcessing
>

interface FakeEmOptions {
    commitError?: Error
}

const OLD_CONTENT = 'old content'
const NEW_CONTENT = 'new content that differs'

const buildRequest = (body: Record<string, unknown>): Request =>
    ({
        params: { id: 'memo-1' },
        query: {},
        body,
        context: { requestUser: { project: { uuid: 'project-1' } } },
    }) as unknown as Request

const buildResponse = () => {
    const res = {
        status: jest.fn(),
        json: jest.fn(),
        set: jest.fn(),
        send: jest.fn(),
    }
    res.status.mockReturnValue(res)
    res.json.mockReturnValue(res)
    res.send.mockReturnValue(res)
    return res as unknown as Response & {
        status: jest.Mock
        json: jest.Mock
    }
}

describe('updateMemo queue publication order', () => {
    let callOrder: string[]
    let fakeEm: Record<string, jest.Mock>
    let memo: Record<string, unknown>

    const installMocks = (options: FakeEmOptions = {}) => {
        callOrder = []

        fakeEm = {
            begin: jest.fn(async () => {
                callOrder.push('begin')
            }),
            persist: jest.fn(),
            create: jest.fn((_entity: unknown, data: unknown) => data),
            nativeDelete: jest.fn(async () => {}),
            persistAndFlush: jest.fn(async () => {
                callOrder.push('persistAndFlush')
            }),
            commit: jest.fn(async () => {
                callOrder.push('commit')
                if (options.commitError) {
                    throw options.commitError
                }
            }),
            rollback: jest.fn(async () => {
                callOrder.push('rollback')
            }),
        }

        memo = {
            uuid: 'memo-1',
            processing_status: 'processed',
            title: 'memo title',
            content_hash: sha256(OLD_CONTENT),
            content_length: OLD_CONTENT.length,
            updated_at: new Date('2025-01-01T00:00:00.000Z'),
        }

        DI.em = {
            getConnection: () => ({ execute: jest.fn(async () => []) }),
            fork: () => fakeEm,
        } as unknown as typeof DI.em

        DI.memos = {
            findOne: jest.fn(async () => memo),
        } as unknown as typeof DI.memos

        DI.memoContents = {
            findOne: jest.fn(async () => ({ uuid: 'memo-content-1', content: OLD_CONTENT })),
        } as unknown as typeof DI.memoContents

        mockSendMemoForAsyncProcessing.mockReset()
        mockSendMemoForAsyncProcessing.mockImplementation(async () => {
            callOrder.push('sendMemoForAsyncProcessing')
        })
    }

    beforeEach(() => {
        installMocks()
    })

    it('publishes only after the transaction has been committed', async () => {
        const res = buildResponse()

        await updateMemo(buildRequest({ content: NEW_CONTENT }), res)

        expect(fakeEm.commit).toHaveBeenCalled()
        expect(mockSendMemoForAsyncProcessing).toHaveBeenCalledTimes(1)
        expect(callOrder.indexOf('commit')).toBeGreaterThanOrEqual(0)
        expect(callOrder.indexOf('commit')).toBeLessThan(callOrder.indexOf('sendMemoForAsyncProcessing'))
        expect(res.status).toHaveBeenCalledWith(200)
    })

    it('does not publish when the commit fails, and rolls back', async () => {
        installMocks({ commitError: new Error('commit failed') })
        const res = buildResponse()

        await updateMemo(buildRequest({ content: NEW_CONTENT }), res)

        expect(fakeEm.commit).toHaveBeenCalled()
        expect(mockSendMemoForAsyncProcessing).not.toHaveBeenCalled()
        expect(fakeEm.rollback).toHaveBeenCalled()
        expect(res.status).toHaveBeenCalledWith(503)
    })

    it('does not publish when the content hash is unchanged', async () => {
        installMocks()
        const res = buildResponse()

        await updateMemo(buildRequest({ content: OLD_CONTENT }), res)

        expect(fakeEm.commit).toHaveBeenCalled()
        expect(mockSendMemoForAsyncProcessing).not.toHaveBeenCalled()
        expect(res.status).toHaveBeenCalledWith(200)
    })

    it('marks updated content as received so a failed publish is retried by the stuck-memo sweeper', async () => {
        const res = buildResponse()

        await updateMemo(buildRequest({ content: NEW_CONTENT }), res)

        expect(memo.processing_status).toBe('received')
    })

    it('keeps the committed update when the queue publish fails after commit', async () => {
        installMocks()
        mockSendMemoForAsyncProcessing.mockImplementation(async () => {
            callOrder.push('sendMemoForAsyncProcessing')
            throw new Error('queue unavailable')
        })
        const res = buildResponse()

        await updateMemo(buildRequest({ content: NEW_CONTENT }), res)

        expect(fakeEm.commit).toHaveBeenCalled()
        expect(mockSendMemoForAsyncProcessing).toHaveBeenCalledTimes(1)
        expect(fakeEm.rollback).not.toHaveBeenCalled()
        expect(memo.processing_status).toBe('received')
        expect(res.status).toHaveBeenCalledWith(200)
    })
})

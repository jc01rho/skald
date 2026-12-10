jest.mock('@/memoProcessingServer/memoOperations', () => ({ CONTEXTUAL_RETRIEVAL_ENABLED: false }))

const mockSendMemoForAsyncProcessing = jest.fn()
jest.mock('@/lib/createMemoUtils', () => ({
    sendMemoForAsyncProcessing: (...args: unknown[]) => mockSendMemoForAsyncProcessing(...args),
}))

const mockFindMemo = jest.fn()
const mockExecute = jest.fn()

jest.mock('@/di', () => ({
    DI: {
        em: { getConnection: () => ({ execute: (...args: unknown[]) => mockExecute(...args) }) },
        memos: { findOne: (...args: unknown[]) => mockFindMemo(...args) },
    },
}))

jest.mock('@/lib/logger', () => ({
    logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import { checkAndQueueLazyReprocess } from '../lib/lazyReprocessService'

// jest.requireMock returns the writable mock object rather than the read-only ES module namespace.
const memoOperationsMock = jest.requireMock('@/memoProcessingServer/memoOperations') as {
    CONTEXTUAL_RETRIEVAL_ENABLED: boolean
}

const emptyResult = { checkedCount: 0, needsReprocessCount: 0, queuedCount: 0, memoUuids: [] }

describe('checkAndQueueLazyReprocess', () => {
    beforeEach(() => {
        memoOperationsMock.CONTEXTUAL_RETRIEVAL_ENABLED = false
        mockExecute.mockReset()
        mockFindMemo.mockReset()
        mockSendMemoForAsyncProcessing.mockReset()
    })

    it('does nothing when contextual retrieval is disabled', async () => {
        // Mocks return real-looking rows so this test fails if the disabled setting is ignored:
        // without the gate the service queries, clears chunks and re-queues.
        mockExecute.mockResolvedValue([{ uuid: 'memo-a', title: 'Doc A' }])
        mockFindMemo.mockResolvedValue({ uuid: 'memo-a', title: 'Doc A' })
        mockSendMemoForAsyncProcessing.mockResolvedValue(undefined)

        const result = await checkAndQueueLazyReprocess(['memo-a'], 'project-1')

        expect(result).toEqual(emptyResult)
        expect(mockExecute).not.toHaveBeenCalled()
        expect(mockSendMemoForAsyncProcessing).not.toHaveBeenCalled()
    })

    it('queues processed memos without deleting chunks and binds UUIDs as parameters', async () => {
        memoOperationsMock.CONTEXTUAL_RETRIEVAL_ENABLED = true
        mockExecute
            .mockResolvedValueOnce([{ uuid: 'memo-a', title: 'Doc A' }])
            .mockResolvedValueOnce([{ uuid: 'memo-a' }])
        mockFindMemo.mockResolvedValue({ uuid: 'memo-a', title: 'Doc A' })
        mockSendMemoForAsyncProcessing.mockResolvedValue(undefined)

        const result = await checkAndQueueLazyReprocess(['memo-a', 'memo-a'], 'project-1')

        expect(result).toEqual({
            checkedCount: 1,
            needsReprocessCount: 1,
            queuedCount: 1,
            memoUuids: ['memo-a'],
        })
        expect(mockSendMemoForAsyncProcessing).toHaveBeenCalledTimes(1)

        const sqlStatements = mockExecute.mock.calls.map((call) => String(call[0]))
        expect(sqlStatements.filter((sql) => /DELETE/i.test(sql))).toEqual([])
        expect(
            sqlStatements.filter((sql) => /skald_memochunk|skald_memoparentchunk|skald_memosummary/.test(sql))
        ).toEqual([])

        const [selectSql, selectParams] = mockExecute.mock.calls[0]
        expect(selectSql).toContain('ANY(?::uuid[])')
        expect(selectSql).not.toContain("'memo-a'")
        expect(selectSql).toContain("processing_status = 'processed'")
        expect(selectParams).toEqual([['memo-a'], 'project-1', 10])
    })

    it('skips a memo another caller already queued', async () => {
        memoOperationsMock.CONTEXTUAL_RETRIEVAL_ENABLED = true
        mockExecute.mockResolvedValueOnce([{ uuid: 'memo-a', title: 'Doc A' }]).mockResolvedValueOnce([])
        mockFindMemo.mockResolvedValue({ uuid: 'memo-a', title: 'Doc A' })

        const result = await checkAndQueueLazyReprocess(['memo-a'], 'project-1')

        expect(result.queuedCount).toBe(0)
        expect(result.memoUuids).toEqual([])
        expect(mockSendMemoForAsyncProcessing).not.toHaveBeenCalled()
    })
})

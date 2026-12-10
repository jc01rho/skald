import { EntityManager } from '@mikro-orm/core'
import { processMemo } from '@/memoProcessingServer/processMemo'
import { createMemoChunks, generateMemoSummary } from '@/memoProcessingServer/memoOperations'
import { updateMemoStatus } from '@/lib/memoStatusUtils'

jest.mock('@/memoProcessingServer/memoOperations', () => ({
    createMemoChunks: jest.fn(),
    generateMemoSummary: jest.fn(),
    CONTEXTUAL_RETRIEVAL_ENABLED: false,
}))

jest.mock('@/lib/memoStatusUtils', () => ({
    updateMemoStatus: jest.fn(),
}))

jest.mock('@/services/documentProcessingService', () => ({
    DocumentProcessingService: { sendDocumentForProcessing: jest.fn() },
}))

jest.mock('@/services/usageTrackingService', () => ({
    UsageTrackingService: jest.fn(),
}))

jest.mock('@/services/wiki/wikiCompilerService', () => ({
    WikiCompilerService: {
        enqueueRefreshForMemo: jest.fn().mockResolvedValue(null),
        dispatchRefreshRequest: jest.fn(),
        processPendingRefreshes: jest.fn(),
    },
}))

const TRANSACTION = { transaction: 'memo-tx' }
const MEMO_UUID = 'memo-1'
const PROJECT_UUID = 'project-1'
const CONTENT = 'memo content that should be chunked and summarized'

const memoRow = {
    memo_uuid: MEMO_UUID,
    project_id: PROJECT_UUID,
    type: 'text',
    title: 'Memo title',
    content: CONTENT,
}

function setUp(options: { flushError?: Error } = {}) {
    const calls: string[] = []
    const execute = jest.fn().mockImplementation((sql: string) => {
        if (String(sql).trim().startsWith('DELETE FROM')) {
            calls.push('delete')
        }
        return Promise.resolve(sql.includes('FROM skald_memo') ? [memoRow] : [])
    })
    const work = {
        getConnection: () => ({ execute }),
        getTransactionContext: () => TRANSACTION,
        begin: jest.fn(async () => {
            calls.push('begin')
        }),
        flush: jest.fn(async () => {
            calls.push('flush')
            if (options.flushError) {
                throw options.flushError
            }
        }),
        commit: jest.fn(async () => {
            calls.push('commit')
        }),
        rollback: jest.fn(async () => {
            calls.push('rollback')
        }),
    }
    const em = {
        getConnection: () => ({ execute }),
        fork: jest.fn(() => work),
    }
    return { em: em as unknown as EntityManager, work, execute, calls }
}

beforeEach(() => {
    jest.clearAllMocks()
    ;(updateMemoStatus as jest.Mock).mockResolvedValue(undefined)
    ;(createMemoChunks as jest.Mock).mockResolvedValue(undefined)
    ;(generateMemoSummary as jest.Mock).mockResolvedValue(undefined)
})

describe('processMemo memo summary gating', () => {
    it('generates a summary for the configured cli-proxy-api provider', async () => {
        const { em } = setUp()

        await processMemo(em, MEMO_UUID)

        expect(createMemoChunks).toHaveBeenCalledWith(expect.anything(), MEMO_UUID, PROJECT_UUID, CONTENT, 'Memo title')
        expect(generateMemoSummary).toHaveBeenCalledWith(expect.anything(), MEMO_UUID, CONTENT, PROJECT_UUID)
    })
})

describe('processMemo chunk replacement', () => {
    it('builds chunks before opening the transaction, then swaps old rows for new ones atomically', async () => {
        const { em, work, execute, calls } = setUp()
        ;(createMemoChunks as jest.Mock).mockImplementation(async () => {
            calls.push('build')
        })

        await processMemo(em, MEMO_UUID)

        expect(createMemoChunks).toHaveBeenCalledWith(work, MEMO_UUID, PROJECT_UUID, CONTENT, 'Memo title')
        expect(calls).toEqual(['build', 'begin', 'delete', 'delete', 'delete', 'flush', 'commit'])

        const deleteCalls = execute.mock.calls.filter(([sql]) => String(sql).trim().startsWith('DELETE FROM'))
        for (const call of deleteCalls) {
            expect(call[2]).toBe('all')
            expect(call[3]).toBe(TRANSACTION)
        }
    })

    it('keeps the previous chunks when building the new ones fails', async () => {
        const { em, work, execute } = setUp()
        ;(createMemoChunks as jest.Mock).mockRejectedValueOnce(new Error('embedding failed'))

        await expect(processMemo(em, MEMO_UUID)).rejects.toThrow('embedding failed')

        expect(work.begin).not.toHaveBeenCalled()
        expect(execute.mock.calls.some(([sql]) => String(sql).trim().startsWith('DELETE FROM'))).toBe(false)
        expect(updateMemoStatus).toHaveBeenLastCalledWith(
            expect.anything(),
            MEMO_UUID,
            expect.objectContaining({ processing_status: 'error' })
        )
    })

    it('rolls the deletes back when writing the new rows fails', async () => {
        const { em, calls } = setUp({ flushError: new Error('insert failed') })

        await expect(processMemo(em, MEMO_UUID)).rejects.toThrow('insert failed')

        expect(calls).toEqual(['begin', 'delete', 'delete', 'delete', 'flush', 'rollback'])
    })
})

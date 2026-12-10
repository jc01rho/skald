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

function setUp() {
    const execute = jest.fn().mockImplementation((sql: string) =>
        Promise.resolve(sql.includes('FROM skald_memo') ? [memoRow] : [])
    )
    const tx = {
        getConnection: () => ({ execute }),
        getTransactionContext: () => TRANSACTION,
    }
    const em = {
        getConnection: () => ({ execute }),
        transactional: jest.fn((cb: (inner: typeof tx) => unknown) => cb(tx)),
    }
    return { em: em as unknown as EntityManager, emStub: em, execute, tx }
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
    it('deletes old chunks and summaries inside the write transaction so a failed attempt keeps them', async () => {
        const { em, emStub, execute } = setUp()
        ;(createMemoChunks as jest.Mock).mockRejectedValueOnce(new Error('embedding failed'))

        await expect(processMemo(em, MEMO_UUID)).rejects.toThrow('embedding failed')

        expect(emStub.transactional).toHaveBeenCalledTimes(1)

        const deleteCalls = execute.mock.calls.filter(([sql]) => String(sql).trim().startsWith('DELETE FROM'))
        expect(deleteCalls).toHaveLength(3)
        for (const call of deleteCalls) {
            expect(call[2]).toBe('all')
            expect(call[3]).toBe(TRANSACTION)
        }

        expect(updateMemoStatus).toHaveBeenLastCalledWith(
            expect.anything(),
            MEMO_UUID,
            expect.objectContaining({ processing_status: 'error' })
        )
    })
})

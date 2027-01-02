import { HybridSearchService } from '../embeddings/hybridSearch'
import { DI } from '../di'
import { cacheSearchResults, getCachedSearchResults } from '../lib/ragCache'

jest.mock('../lib/ragCache', () => ({
    getCachedSearchResults: jest.fn().mockResolvedValue(null),
    cacheSearchResults: jest.fn().mockResolvedValue(undefined),
}))

const mockGetCached = getCachedSearchResults as jest.Mock
const mockCache = cacheSearchResults as jest.Mock

const project = { uuid: 'project-1' } as any

const vectorRow = {
    uuid: 'chunk-vector',
    chunk_content: 'vector branch content',
    memo_uuid: 'memo-vector',
    memo_title: 'vector memo',
    vector_score: 0.91,
}

const bm25Row = {
    uuid: 'chunk-bm25',
    chunk_content: 'bm25 branch content',
    memo_uuid: 'memo-bm25',
    memo_title: 'bm25 memo',
    bm25_score: 0.77,
}

function mockExecute(options: { vectorFails?: boolean; bm25Fails?: boolean } = {}) {
    const execute = jest.fn(async (sql: string) => {
        if (sql.includes('set_config')) {
            return []
        }
        if (sql.includes('vector_score')) {
            if (options.vectorFails) {
                throw new Error('connection terminated unexpectedly')
            }
            return [vectorRow]
        }
        if (options.bm25Fails) {
            throw new Error('connection terminated unexpectedly')
        }
        return [bm25Row]
    })

    const connection = { execute }
    const txEm = { getConnection: () => connection, getTransactionContext: () => undefined }
    DI.em = {
        getConnection: () => connection,
        transactional: async (callback: (em: typeof txEm) => Promise<unknown>) => callback(txEm),
    } as any

    return execute
}

describe('HybridSearch cache on sub-search failure', () => {
    beforeEach(() => {
        mockGetCached.mockReset()
        mockGetCached.mockResolvedValue(null)
        mockCache.mockReset()
        mockCache.mockResolvedValue(undefined)
    })

    it('does not cache when the vector sub-search fails', async () => {
        mockExecute({ vectorFails: true })

        const results = await HybridSearchService.hybridSearch(
            project,
            Array(2048).fill(0),
            'transient vector failure',
            {
                topK: 5,
            }
        )

        // Live request still degrades gracefully to the surviving BM25 branch.
        expect(results.map((result) => result.memo_uuid)).toEqual(['memo-bm25'])
        expect(mockCache).not.toHaveBeenCalled()
    })

    it('does not cache when the BM25 sub-search fails', async () => {
        mockExecute({ bm25Fails: true })

        const results = await HybridSearchService.hybridSearch(project, Array(2048).fill(0), 'transient bm25 failure', {
            topK: 5,
        })

        expect(results.map((result) => result.memo_uuid)).toEqual(['memo-vector'])
        expect(mockCache).not.toHaveBeenCalled()
    })

    it('does not cache when both sub-searches fail', async () => {
        mockExecute({ vectorFails: true, bm25Fails: true })

        const results = await HybridSearchService.hybridSearch(
            project,
            Array(2048).fill(0),
            'transient total failure',
            {
                topK: 5,
            }
        )

        expect(results).toEqual([])
        expect(mockCache).not.toHaveBeenCalled()
    })

    it('caches when every sub-search succeeds', async () => {
        mockExecute()

        const results = await HybridSearchService.hybridSearch(project, Array(2048).fill(0), 'healthy hybrid query', {
            topK: 5,
        })

        expect(results.map((result) => result.memo_uuid).sort()).toEqual(['memo-bm25', 'memo-vector'])
        expect(mockCache).toHaveBeenCalledTimes(1)
        expect(mockCache.mock.calls[0][2]).toEqual(results)
    })
})

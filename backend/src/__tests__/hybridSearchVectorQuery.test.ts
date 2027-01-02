import { HybridSearchService } from '../embeddings/hybridSearch'
import { DI } from '../di'

jest.mock('../lib/ragCache', () => ({
    getCachedSearchResults: jest.fn().mockResolvedValue(null),
    cacheSearchResults: jest.fn().mockResolvedValue(undefined),
}))

describe('HybridSearch vector arm query shape', () => {
    it('orders by ascending distance in a subquery and tunes HNSW inside the same transaction', async () => {
        const execute = jest.fn(async (sql: string, _params?: unknown[], _method?: string, _ctx?: unknown) => {
            if (sql.includes('set_config')) {
                return []
            }
            if (sql.includes('vector_score')) {
                return [
                    {
                        uuid: 'chunk-1',
                        chunk_content: 'nearest chunk',
                        memo_uuid: 'memo-1',
                        memo_title: 'memo',
                        doc_type: null,
                        vector_score: 0.9,
                    },
                ]
            }
            return []
        })
        const connection = { execute }
        const transactionContext = { id: 'tx-1' }
        const transactional = jest.fn(
            async (callback: (em: { getConnection: () => typeof connection; getTransactionContext: () => unknown }) => Promise<unknown>) =>
                callback({ getConnection: () => connection, getTransactionContext: () => transactionContext })
        )
        DI.em = { getConnection: () => connection, transactional } as any

        const results = await HybridSearchService.hybridSearch(
            { uuid: 'project-1' } as any,
            Array(512).fill(0),
            'vector query about indexing',
            { topK: 5 }
        )

        expect(results.map((result) => result.uuid)).toEqual(['chunk-1'])
        expect(transactional).toHaveBeenCalledTimes(1)

        const sqls = execute.mock.calls.map((call) => String(call[0]))
        const vectorSql = sqls.find((sql) => sql.includes('vector_score'))
        expect(vectorSql).toBeDefined()
        expect(vectorSql).toMatch(/ORDER BY distance\s+LIMIT \?/)
        expect(vectorSql).toContain('(1 - nearest.distance) as vector_score')
        expect(vectorSql).not.toContain('ORDER BY vector_score DESC')

        expect(sqls.some((sql) => sql.includes("set_config('hnsw.iterative_scan', 'strict_order', true)"))).toBe(true)
        const efSearchCall = execute.mock.calls.find((call) =>
            String(call[0]).includes("set_config('hnsw.ef_search', ?, true)")
        )
        expect(efSearchCall?.[1]).toEqual(['150'])
        const vectorCall = execute.mock.calls.find((call) => String(call[0]).includes('vector_score'))
        expect(vectorCall?.[3]).toBe(transactionContext)
        expect(efSearchCall?.[3]).toBe(transactionContext)
        const tuningCall = execute.mock.calls.find((call) => String(call[0]).includes("set_config('hnsw.iterative_scan'"))
        expect(tuningCall?.[3]).toBe(transactionContext)
    })
})

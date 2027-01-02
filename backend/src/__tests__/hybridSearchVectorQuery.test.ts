import { HybridSearchService } from '../embeddings/hybridSearch'
import { DI } from '../di'

jest.mock('../lib/ragCache', () => ({
    getCachedSearchResults: jest.fn().mockResolvedValue(null),
    cacheSearchResults: jest.fn().mockResolvedValue(undefined),
}))

const vectorRow = (index: number) => ({
    uuid: `chunk-${index}`,
    chunk_content: `nearest chunk ${index}`,
    memo_uuid: `memo-${index}`,
    memo_title: 'memo',
    doc_type: null,
    vector_score: 0.9,
})

const setup = (options: { extversion?: string; rowsForLimit?: (limit: number) => unknown[] | null } = {}) => {
    const execute = jest.fn(async (sql: string, params?: unknown[], _method?: string, _ctx?: unknown) => {
        if (sql.includes('extversion')) {
            return [{ extversion: options.extversion ?? '0.8.0' }]
        }
        if (sql.includes('set_config')) {
            return []
        }
        if (sql.includes('vector_score')) {
            const limit = Number(params?.[params.length - 1] ?? 0)
            return options.rowsForLimit ? options.rowsForLimit(limit) : []
        }
        return []
    })
    const transactionContext = { id: 'tx-1' }
    const transactional = jest.fn(async (callback: (trx: unknown) => Promise<unknown>) => callback(transactionContext))
    const connection = { execute, transactional }
    DI.em = { getConnection: () => connection } as any
    return { execute, transactional, transactionContext }
}

describe('HybridSearch vector arm query shape', () => {
    it('uses an HNSW-order subquery and tunes iterative scan plus ef_search inside the transaction', async () => {
        const { execute, transactional, transactionContext } = setup({
            rowsForLimit: (limit) => Array.from({ length: limit }, (_, i) => vectorRow(i)),
        })

        const results = await HybridSearchService.hybridSearch(
            { uuid: 'project-1' } as any,
            Array(512).fill(0),
            'vector query about indexing',
            { topK: 5 }
        )

        expect(results.map((result) => result.uuid)[0]).toBe('chunk-0')
        expect(transactional).toHaveBeenCalledTimes(1)

        const sqls = execute.mock.calls.map((call) => String(call[0]))
        const vectorSql = sqls.find((sql) => sql.includes('vector_score'))
        expect(vectorSql).toBeDefined()
        expect(vectorSql).toMatch(/ORDER BY distance\s+LIMIT \?/)
        expect(vectorSql).toContain('(1 - nearest.distance) as vector_score')

        const tuningCall = execute.mock.calls.find((call) =>
            String(call[0]).includes("set_config('hnsw.iterative_scan', 'strict_order', true)")
        )
        expect(tuningCall?.[1]).toEqual(['150'])
        expect(tuningCall?.[3]).toBe(transactionContext)

        const vectorCall = execute.mock.calls.find((call) => String(call[0]).includes('vector_score'))
        expect(vectorCall?.[3]).toBe(transactionContext)
        expect(sqls.some((sql) => sql.includes("set_config('enable_indexscan', 'off', true)"))).toBe(false)
    })

    it('falls back to an exact scan when pgvector has no iterative scan (older than 0.8)', async () => {
        const { execute } = setup({
            extversion: '0.7.4',
            rowsForLimit: (limit) => Array.from({ length: limit }, (_, i) => vectorRow(i)),
        })

        const results = await HybridSearchService.hybridSearch(
            { uuid: 'project-1' } as any,
            Array(512).fill(0),
            'vector query about indexing',
            { topK: 5 }
        )

        expect(results).toHaveLength(5)
        const sqls = execute.mock.calls.map((call) => String(call[0]))
        expect(sqls.some((sql) => sql.includes("set_config('hnsw.iterative_scan'"))).toBe(false)
        expect(sqls.some((sql) => sql.includes("set_config('enable_indexscan', 'off', true)"))).toBe(true)
        expect(sqls.filter((sql) => sql.includes('vector_score'))).toHaveLength(1)
    })

    it('retries with an exact scan when the indexed query returns fewer rows than requested', async () => {
        let vectorCalls = 0
        const { execute } = setup({
            extversion: '0.8.0',
            rowsForLimit: (limit) => {
                vectorCalls++
                return vectorCalls === 1 ? [vectorRow(0)] : Array.from({ length: limit }, (_, i) => vectorRow(i))
            },
        })

        const results = await HybridSearchService.hybridSearch(
            { uuid: 'project-1' } as any,
            Array(512).fill(0),
            'vector query about indexing',
            { topK: 5 }
        )

        expect(results).toHaveLength(5)
        const sqls = execute.mock.calls.map((call) => String(call[0]))
        expect(sqls.filter((sql) => sql.includes('vector_score'))).toHaveLength(2)
        expect(sqls.some((sql) => sql.includes("set_config('enable_indexscan', 'off', true)"))).toBe(true)
    })

    it('caps hnsw.ef_search at 1000 for very large topK', async () => {
        const { execute } = setup({
            rowsForLimit: (limit) => Array.from({ length: limit }, (_, i) => vectorRow(i)),
        })

        await HybridSearchService.hybridSearch(
            { uuid: 'project-1' } as any,
            Array(512).fill(0),
            'vector query about indexing',
            { topK: 600 }
        )

        const tuningCall = execute.mock.calls.find((call) =>
            String(call[0]).includes("set_config('hnsw.iterative_scan', 'strict_order', true)")
        )
        expect(tuningCall?.[1]).toEqual(['1000'])
    })
})

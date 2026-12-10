jest.mock('@/settings', () => ({
    ...jest.requireActual('@/settings'),
    POST_RERANK_TOP_K: 50,
}))

jest.mock('@/services/rerankService', () => ({
    RerankService: {
        rerank: jest.fn(),
    },
}))

import { RerankService } from '@/services/rerankService'
import { __testables__ } from '../agents/chatAgent/ragGraph'

const rerankMock = RerankService.rerank as jest.Mock

const buildChunkResults = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
        chunk: {
            uuid: `chunk-${i}`,
            chunk_content: `content-${i}`,
            chunk_index: i,
            embedding: [i],
            memo_uuid: `memo-${i}`,
            project_uuid: 'project-1',
        },
        distance: 0.5,
    }))

describe('rerank batch index contract', () => {
    const originalFetch = global.fetch

    afterEach(() => {
        global.fetch = originalFetch
        jest.restoreAllMocks()
        rerankMock.mockReset()
    })

    it('returns batch-relative indices even when the caller passes a batchOffset', async () => {
        const actualRerankService = jest.requireActual('@/services/rerankService').RerankService
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                results: [
                    { index: 1, relevance_score: 0.9 },
                    { index: 0, relevance_score: 0.1 },
                ],
            }),
        }) as unknown as typeof fetch

        const results = await actualRerankService.rerank('query', ['batch-doc-0', 'batch-doc-1'], undefined, {
            batchOffset: 22,
            totalCount: 30,
        })

        expect(results.map((result: { index: number }) => result.index)).toEqual([1, 0])
        expect(results.map((result: { document: string }) => result.document)).toEqual(['batch-doc-1', 'batch-doc-0'])
    })

    it('maps multi-batch rerank scores back onto the correct global chunks', async () => {
        const chunkResults = buildChunkResults(30)

        // Mirrors rerankService: the returned index is relative to the batch the service received.
        rerankMock.mockImplementation(async (_query: string, documents: string[]) => {
            const lastIndex = documents.length - 1
            return [
                { index: lastIndex, document: documents[lastIndex], relevance_score: 0.95 },
                { index: 0, document: documents[0], relevance_score: 0.4 },
            ]
        })

        const result = await __testables__.rerankNode({
            project: { uuid: 'project-1' },
            query: 'plain question',
            filters: [],
            clientSystemPrompt: null,
            userContext: null,
            ragConfig: {
                llmProvider: 'cli-proxy-api',
                references: { enabled: true },
                queryRewrite: { enabled: false },
                vectorSearch: { topK: 30, similarityThreshold: 0 },
                reranking: { enabled: true, topK: 25, mmrEnabled: false },
            },
            chatId: null,
            conversationHistory: null,
            queryUnderstanding: null,
            rewrittenQuery: null,
            subQuestions: null,
            chunkResults,
            rerankedResults: [],
            memoPropertiesMap: null,
            parentChunkMap: null,
            precomputedQueryEmbedding: null,
            cragValidation: null,
            prompt: null,
            contextStr: null,
            exactLookupKeys: null,
            exactLookupResults: null,
            lookupHit: null,
            wikiTraversal: null,
        } as never)

        // batchSize for rerank-2-lite is 22, so 30 chunks become batches [0..21] and [22..29].
        const calls = rerankMock.mock.calls as Array<[string, string[], unknown, { batchOffset?: number }?]>
        expect(calls).toHaveLength(2)
        expect(calls.map((call) => call[3]?.batchOffset)).toEqual([0, 22])

        const reranked = result.rerankedResults as Array<{ index: number; document: string; embedding: number[] }>

        expect(reranked.map((entry) => [entry.index, entry.document, entry.embedding])).toEqual([
            [21, 'content-21', [21]],
            [29, 'content-29', [29]],
            [0, 'content-0', [0]],
            [22, 'content-22', [22]],
        ])
    })
})

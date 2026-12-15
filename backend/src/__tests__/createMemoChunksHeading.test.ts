import { EntityManager } from '@mikro-orm/core'

jest.mock('@/services/embeddingService', () => ({
    EmbeddingService: {
        generateEmbedding: jest.fn(async () => new Array(512).fill(0.01)),
    },
}))

jest.mock('@/lib/chunkProcessor', () => ({
    processChunksWithContext: jest.fn(async (chunks: Array<{ content: string; index: number }>) =>
        chunks.map((c) => ({ content: `[CONTEXT: LLM] ${c.content}`, index: c.index }))
    ),
}))

interface CapturedChild {
    chunk_content: string
    embedding_v2?: unknown
}

function buildLongDocument(): string {
    const filler = '본문 문장입니다. '.repeat(30)
    return [
        '# 개요',
        '',
        filler,
        '',
        '## 설치',
        '',
        filler,
        '',
        '### 요구사항',
        '',
        filler,
        '',
        '# 부록',
        '',
        filler,
    ].join('\n')
}

async function runCreateMemoChunks(modulePath: string): Promise<{ embeddingInputs: string[]; children: CapturedChild[] }> {
    jest.resetModules()
    const embeddingService = require('@/services/embeddingService') as {
        EmbeddingService: { generateEmbedding: jest.Mock }
    }
    embeddingService.EmbeddingService.generateEmbedding.mockClear()
    embeddingService.EmbeddingService.generateEmbedding.mockImplementation(async () => new Array(512).fill(0.01))

    const emHolder: { children: CapturedChild[] } = { children: [] }
    const em = {
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
            const record = { ...data } as unknown as CapturedChild
            emHolder.children.push(record)
            return record
        }),
        persist: jest.fn(),
    } as unknown as EntityManager

    const operations = require(modulePath) as {
        createMemoChunks: (em: EntityManager, memoUuid: string, projectId: string, content: string, title: string | null) => Promise<void>
    }
    await operations.createMemoChunks(em, 'memo-uuid', 'project-uuid', buildLongDocument(), '문서 제목')

    const embeddingInputs = embeddingService.EmbeddingService.generateEmbedding.mock.calls.map((call) => String(call[0]))
    return { embeddingInputs, children: emHolder.children }
}

describe('createMemoChunks heading prefix', () => {
    const originalHeadingEnv = process.env.HEADING_PATH_PREFIX_ENABLED
    const originalContextualEnv = process.env.CONTEXTUAL_RETRIEVAL_ENABLED

    afterEach(() => {
        if (originalHeadingEnv === undefined) delete process.env.HEADING_PATH_PREFIX_ENABLED
        else process.env.HEADING_PATH_PREFIX_ENABLED = originalHeadingEnv
        if (originalContextualEnv === undefined) delete process.env.CONTEXTUAL_RETRIEVAL_ENABLED
        else process.env.CONTEXTUAL_RETRIEVAL_ENABLED = originalContextualEnv
        jest.resetModules()
    })

    it('prefixes embedding input with the heading path and keeps chunk_content unchanged', async () => {
        delete process.env.HEADING_PATH_PREFIX_ENABLED
        delete process.env.CONTEXTUAL_RETRIEVAL_ENABLED

        const { embeddingInputs, children } = await runCreateMemoChunks('../memoProcessingServer/memoOperations')

        expect(embeddingInputs.length).toBeGreaterThan(1)
        expect(embeddingInputs.some((input) => input.includes('[제목: 문서 제목] > 개요 > 설치 > 요구사항 ---'))).toBe(true)
        expect(embeddingInputs.some((input) => input.includes('[제목: 문서 제목] > 부록 ---'))).toBe(true)
        for (const child of children) {
            expect(child.chunk_content).not.toContain('[제목:')
            expect(child.chunk_content).not.toContain('요구사항 ---')
        }
    })

    it('disables the heading prefix when HEADING_PATH_PREFIX_ENABLED=false', async () => {
        process.env.HEADING_PATH_PREFIX_ENABLED = 'false'
        delete process.env.CONTEXTUAL_RETRIEVAL_ENABLED

        const { embeddingInputs } = await runCreateMemoChunks('../memoProcessingServer/memoOperations')

        expect(embeddingInputs.length).toBeGreaterThan(1)
        for (const input of embeddingInputs) {
            expect(input).not.toContain('> 개요')
            expect(input).not.toContain('> 설치')
            expect(input).not.toContain('> 요구사항')
            expect(input).not.toContain('> 부록')
        }
    })

    it('prefers the LLM contextual path over the heading prefix when contextual retrieval is on', async () => {
        delete process.env.HEADING_PATH_PREFIX_ENABLED
        process.env.CONTEXTUAL_RETRIEVAL_ENABLED = 'true'

        const { embeddingInputs } = await runCreateMemoChunks('../memoProcessingServer/memoOperations')

        expect(embeddingInputs.length).toBeGreaterThan(1)
        for (const input of embeddingInputs) {
            expect(input).toContain('[CONTEXT: LLM]')
            expect(input).not.toContain('[제목: 문서 제목] >')
        }
    })
})

import { createMemoSummaryAgent } from '../agents/memoSummaryAgent'
import { LLMService } from '../services/llmService'

jest.mock('../services/llmService', () => ({ LLMService: { getLLM: jest.fn() } }))
jest.mock('../settings', () => ({ ...jest.requireActual('../settings'), CLI_PROXY_API_KEY: 'test-key' }))

describe('memo summary agent', () => {
    const summarizeReply = (content: string) => {
        ;(LLMService.getLLM as jest.Mock).mockReturnValue({ invoke: jest.fn(async () => ({ content })) })
        return createMemoSummaryAgent().summarize('memo text')
    }

    beforeEach(() => {
        jest.spyOn(console, 'log').mockImplementation(() => {})
        jest.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
        jest.restoreAllMocks()
    })

    it.each([
        ['bare JSON', '{"summary": "the gist"}'],
        ['fenced JSON', '```json\n{"summary": "the gist"}\n```'],
        ['plain text instead of JSON', 'the gist'],
    ])('returns the summary from %s', async (_label, reply) => {
        await expect(summarizeReply(reply)).resolves.toEqual({ summary: 'the gist' })
    })

    it.each([
        ['an empty reply', ''],
        ['truncated JSON', '{"summary": "the gi'],
    ])('rejects %s', async (_label, reply) => {
        await expect(summarizeReply(reply)).rejects.toThrow()
    })
})

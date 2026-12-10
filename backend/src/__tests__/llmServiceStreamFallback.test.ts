import { ChatOpenAI } from '@langchain/openai'
import { LLMService } from '../services/llmService'
import { reloadLLMConfig } from '../settings'

jest.mock('@langchain/openai', () => ({
    ChatOpenAI: jest.fn(),
}))

const chatOpenAIMock = ChatOpenAI as unknown as jest.Mock

interface FakeLLM {
    model: string
    params: Record<string, any>
}

type StreamFactory = () => AsyncGenerator<any>

function chunk(text: string) {
    return { content: text }
}

function createPrompt(streams: Record<string, StreamFactory>) {
    return {
        pipe: (llm: FakeLLM) => ({
            stream: async () => {
                const factory = streams[llm.model]
                if (!factory) {
                    throw new Error(`no stream configured for model ${llm.model}`)
                }
                return factory()
            },
        }),
    }
}

describe('LLMService.streamWithFallback', () => {
    const keys = [
        'CLI_PROXY_API_KEY',
        'CLI_PROXY_API_BASE_URL',
        'LLM_DEFAULT_CHAT_MODEL',
        'LLM_DEFAULT_CLASSIFICATION_MODEL',
        'LLM_FALLBACK_CHAIN',
        'LLM_REQUEST_TIMEOUT_MS',
    ] as const
    const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    let createdModels: string[]
    let createdParams: Record<string, any>[]

    beforeEach(() => {
        process.env.CLI_PROXY_API_KEY = 'test-key'
        process.env.CLI_PROXY_API_BASE_URL = 'http://llm.test'
        process.env.LLM_DEFAULT_CHAT_MODEL = 'glm'
        process.env.LLM_DEFAULT_CLASSIFICATION_MODEL = 'glm'
        process.env.LLM_FALLBACK_CHAIN = 'glm,parrot'
        delete process.env.LLM_REQUEST_TIMEOUT_MS
        reloadLLMConfig()

        createdModels = []
        createdParams = []
        chatOpenAIMock.mockReset()
        chatOpenAIMock.mockImplementation((params: Record<string, any>) => {
            createdModels.push(params.model)
            createdParams.push(params)
            return { model: params.model, params }
        })
    })

    afterEach(() => {
        for (const key of keys) {
            if (original[key] === undefined) delete process.env[key]
            else process.env[key] = original[key]
        }
        reloadLLMConfig()
    })

    it('rethrows instead of falling back when the stream fails after yielding chunks', async () => {
        const failure = new Error('upstream socket closed')
        const glmStream = async function* () {
            yield chunk('partial-1')
            yield chunk('partial-2')
            throw failure
        }
        const parrotStream = jest.fn(async function* () {
            yield chunk('full-answer')
        })

        const received: string[] = []
        const streaming = LLMService.streamWithFallback({
            prompt: createPrompt({ glm: glmStream, parrot: parrotStream as unknown as StreamFactory }),
            input: {},
        })

        await expect(async () => {
            for await (const yielded of streaming) {
                received.push(yielded.content)
            }
        }).rejects.toThrow('upstream socket closed')

        expect(received).toEqual(['partial-1', 'partial-2'])
        expect(parrotStream).not.toHaveBeenCalled()
        expect(createdModels).toEqual(['glm'])
    })

    it('falls back to the next model when the stream fails before the first chunk', async () => {
        const glmStream = async function* (): AsyncGenerator<any> {
            throw new Error('connect ECONNREFUSED')
        }
        const parrotStream = jest.fn(async function* () {
            yield chunk('recovered-1')
            yield chunk('recovered-2')
        })

        const received: string[] = []
        const streaming = LLMService.streamWithFallback({
            prompt: createPrompt({ glm: glmStream, parrot: parrotStream as unknown as StreamFactory }),
            input: {},
        })

        for await (const yielded of streaming) {
            received.push(yielded.content)
        }

        expect(received).toEqual(['recovered-1', 'recovered-2'])
        expect(parrotStream).toHaveBeenCalledTimes(1)
        expect(createdModels).toEqual(['glm', 'parrot'])
    })

    it('bounds the ChatOpenAI request timeout from env with a sane default', () => {
        const withDefault = LLMService.getLLM({}) as unknown as FakeLLM
        expect(withDefault.params.timeout).toBe(120000)
        expect(withDefault.params.maxRetries).toBe(0)

        process.env.LLM_REQUEST_TIMEOUT_MS = '5000'
        const withOverride = LLMService.getLLM({}) as unknown as FakeLLM
        expect(withOverride.params.timeout).toBe(5000)

        process.env.LLM_REQUEST_TIMEOUT_MS = 'not-a-number'
        const withInvalid = LLMService.getLLM({}) as unknown as FakeLLM
        expect(withInvalid.params.timeout).toBe(120000)
    })
})

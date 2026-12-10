import { ChatOpenAI } from '@langchain/openai'
import { LLMService } from '../services/llmService'
import { reloadLLMConfig } from '../settings'

describe('LLMService.getLLM', () => {
    const keys = [
        'CLI_PROXY_API_KEY',
        'CLI_PROXY_API_BASE_URL',
        'LLM_DEFAULT_CHAT_MODEL',
        'LLM_DEFAULT_CLASSIFICATION_MODEL',
        'LLM_FALLBACK_CHAIN',
    ] as const
    const original = Object.fromEntries(keys.map((key) => [key, process.env[key]]))

    beforeEach(() => {
        process.env.CLI_PROXY_API_KEY = 'test-key'
        process.env.CLI_PROXY_API_BASE_URL = 'http://llm.test/v1'
        process.env.LLM_DEFAULT_CHAT_MODEL = 'glm'
        process.env.LLM_DEFAULT_CLASSIFICATION_MODEL = 'glm'
        process.env.LLM_FALLBACK_CHAIN = 'glm'
        reloadLLMConfig()
    })

    afterEach(() => {
        for (const key of keys) {
            if (original[key] === undefined) delete process.env[key]
            else process.env[key] = original[key]
        }
        reloadLLMConfig()
    })

    it('omits temperature from the request for models that reject it', () => {
        const llm = LLMService.getLLM({ temperature: 0.3, modelOverride: 'aws-bedrock/gpt-6-luna' }) as ChatOpenAI

        expect(llm.model).toBe('aws-bedrock/gpt-6-luna')
        expect(llm.invocationParams().temperature).toBeUndefined()
    })

    it('keeps temperature for models that accept it', () => {
        const llm = LLMService.getLLM({ temperature: 0.3, modelOverride: 'glm' }) as ChatOpenAI

        expect(llm.invocationParams().temperature).toBe(0.3)
    })
})

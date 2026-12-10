import { getLLMConfig } from './settings'

interface LLMModelInfo {
    slug: string
    name: string
    // false when the upstream rejects sampling fields (temperature/top_p)
    supportsTemperature?: boolean
}

export const SUPPORTED_LLM_MODELS: { 'cli-proxy-api': Record<string, LLMModelInfo> } = {
    'cli-proxy-api': {
        // ========================================
        // Available Models
        // Primary fallback chain priority first
        // ========================================
        'aws-bedrock/gpt-6-luna': { slug: 'aws-bedrock/gpt-6-luna', name: 'GPT 6 Luna', supportsTemperature: false },
        glm: { slug: 'glm', name: 'GLM' },
        parrot: { slug: 'parrot', name: 'Parrot' },
        'deepseek/deepseek-v4-pro': { slug: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
        'xiaomi/mimo-v2.5-pro': { slug: 'xiaomi/mimo-v2.5-pro', name: 'Xiaomi MiMo v2.5 Pro' },
        'higher-coding': { slug: 'higher-coding', name: 'Higher Coding' },
        free: { slug: 'free', name: 'Free' },
        // Legacy / additional models
        'mimo-v2.5-pro': { slug: 'mimo-v2.5-pro', name: 'MiMo v2.5 Pro' },
        'grok-4.3': { slug: 'grok-4.3', name: 'Grok 4.3' },
        'gpt-5.2': { slug: 'gpt-5.2', name: 'GPT 5.2' },
        step: { slug: 'step', name: 'Step' },
        'qwen-3.5': { slug: 'qwen-3.5', name: 'Qwen 3.5' },
        'gemini-3.1-pro-preview': { slug: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro Preview' },
        'glm-5': { slug: 'glm-5', name: 'GLM 5' },
        'deepseek-v3.2-reasoner': { slug: 'deepseek-v3.2-reasoner', name: 'DeepSeek V3.2 Reasoner' },
        'gemini-2.5-pro': { slug: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
        'qwen3-max': { slug: 'qwen3-max', name: 'Qwen 3 Max' },
        'qwen3-235b': { slug: 'qwen3-235b', name: 'Qwen 3 235B' },
        'gemini-2.5-flash': { slug: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
        'gemini-2.5-flash-lite': { slug: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite' },
        'gemini-3-flash-preview': { slug: 'gemini-3-flash-preview', name: 'Gemini 3 Flash Preview' },
        'gemini-2.5-computer-use-preview-10-2025': {
            slug: 'gemini-2.5-computer-use-preview-10-2025',
            name: 'Gemini 2.5 Computer Use Preview',
        },
        'kimi-k2-0905': { slug: 'kimi-k2-0905', name: 'Kimi K2 0905' },
        kimi: { slug: 'kimi', name: 'Kimi' },
        'qwen3-max-preview': { slug: 'qwen3-max-preview', name: 'Qwen 3 Max Preview' },
        'qwen3-coder-plus': { slug: 'qwen3-coder-plus', name: 'Qwen 3 Coder Plus' },
        'qwen3-235b-a22b-thinking-2507': {
            slug: 'qwen3-235b-a22b-thinking-2507',
            name: 'Qwen 3 235B A22B Thinking 2507',
        },
        'qwen3-235b-a22b-instruct': { slug: 'qwen3-235b-a22b-instruct', name: 'Qwen 3 235B A22B Instruct' },
        'qwen3-32b': { slug: 'qwen3-32b', name: 'Qwen 3 32B' },
        'deepseek-v3.1': { slug: 'deepseek-v3.1', name: 'DeepSeek V3.1' },
        'deepseek-v3': { slug: 'deepseek-v3', name: 'DeepSeek V3' },
        'deepseek-r1': { slug: 'deepseek-r1', name: 'DeepSeek R1' },
        'deepseek-v3.2': { slug: 'deepseek-v3.2', name: 'DeepSeek V3.2' },
        'deepseek-v3.2-chat': { slug: 'deepseek-v3.2-chat', name: 'DeepSeek V3.2 Chat' },
        'giga-potato': { slug: 'giga-potato', name: 'Giga Potato' },
        sonnet: { slug: 'sonnet', name: 'Sonnet' },
        // opus removed - using free instead
    },
}

/**
 * Get default models based on current runtime configuration
 * This allows hot-reloading of LLM settings
 */
export function getDefaultLLMModels() {
    const config = getLLMConfig()
    const models = SUPPORTED_LLM_MODELS['cli-proxy-api']
    const fallbackSlug = config.fallbackChain[0]
    const resolvedChatModel = models[config.defaultChatModel] || (fallbackSlug ? models[fallbackSlug] : undefined)
    const resolvedClassificationModel =
        models[config.defaultClassificationModel] || (fallbackSlug ? models[fallbackSlug] : undefined)

    if (!resolvedChatModel || !resolvedClassificationModel) {
        throw new Error(
            'No valid default model found from environment/config. Check LLM_DEFAULT_CHAT_MODEL, LLM_DEFAULT_CLASSIFICATION_MODEL, LLM_FALLBACK_CHAIN.'
        )
    }

    return {
        'cli-proxy-api': {
            defaultChatModel: resolvedChatModel,
            defaultClassificationModel: resolvedClassificationModel,
        },
    }
}

// Backward-compatible static export (uses cached config)
export const DEFAULT_LLM_MODELS = getDefaultLLMModels()

export function supportsTemperature(modelSlug: string): boolean {
    return SUPPORTED_LLM_MODELS['cli-proxy-api'][modelSlug]?.supportsTemperature !== false
}

// Helper to check if a model slug is a Gemini model
export function isGeminiModel(modelSlug: string): boolean {
    return modelSlug.startsWith('gemini-')
}

/**
 * Get fallback chain based on current runtime configuration
 */
export function getModelFallbackChains() {
    const config = getLLMConfig()
    return {
        'cli-proxy-api': config.fallbackChain,
    }
}

// Backward-compatible static export (uses cached config)
export const MODEL_FALLBACK_CHAINS = getModelFallbackChains()

// Provider-level fallback chain: cli-proxy-api is the only provider
export const PROVIDER_FALLBACK_CHAIN = ['cli-proxy-api']

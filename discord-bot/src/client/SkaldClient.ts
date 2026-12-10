import { ChatOptions, ChatResponse, SSEEvent } from './types.js'

const MAX_RETRIES = 3
const RETRY_DELAYS_MS = [1000, 2000, 4000]
const REQUEST_TIMEOUT_MS = 30_000
const STREAM_IDLE_TIMEOUT_MS = 60_000
// Only statuses that mean the request was not processed: a 500/502/504 may come after the server
// already accepted the chat, and retrying it would create a duplicate.
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 503])
// Codes Node's fetch reports when the connection itself could not be established,
// i.e. the server never accepted the request.
const RETRYABLE_CONNECTION_CODES = new Set([
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ENOTFOUND',
    'EAI_AGAIN',
    'UND_ERR_CONNECT_TIMEOUT',
])

const sleep = async (ms: number) => {
    await new Promise((resolve) => setTimeout(resolve, ms))
}

class HttpStatusError extends Error {
    readonly status: number

    constructor(message: string, status: number) {
        super(message)
        this.status = status
    }
}

const isAbortError = (error: unknown): boolean =>
    error instanceof Error && (error.name === 'AbortError' || /\babort/i.test(error.message))

const getErrorCode = (error: unknown): string | undefined => {
    const candidate = (error as { code?: unknown } | null)?.code
    return typeof candidate === 'string' ? candidate : undefined
}

const isRetryableError = (error: unknown): boolean => {
    if (error instanceof HttpStatusError) {
        return RETRYABLE_STATUS_CODES.has(error.status)
    }

    // Only a connection that never reached the server can be retried safely; retrying anything
    // else may duplicate a chat the server already accepted, and timeouts may have been accepted.
    if (isAbortError(error)) {
        return false
    }

    const code = getErrorCode(error) ?? getErrorCode((error as { cause?: unknown } | null)?.cause)
    return code !== undefined && RETRYABLE_CONNECTION_CODES.has(code)
}

const readWithIdleTimeout = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
    controller: AbortController,
    timeoutMs: number,
    timeoutMessage: string
): Promise<ReadableStreamReadResult<Uint8Array>> => {
    const readPromise = reader.read()
    // The losing side of the race can reject after the controller aborts.
    readPromise.catch(() => undefined)

    let timer: ReturnType<typeof setTimeout> | undefined
    const idleTimeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            controller.abort()
            reject(new Error(timeoutMessage))
        }, timeoutMs)
    })

    try {
        return await Promise.race([readPromise, idleTimeout])
    } finally {
        if (timer !== undefined) {
            clearTimeout(timer)
        }
    }
}

const buildChatPath = (projectId: string) => `/api/v1/chat/?project_id=${encodeURIComponent(projectId)}`

const normalizeErrorMessage = (error: unknown): string => {
    if (error instanceof Error) {
        return error.message
    }
    if (typeof error === 'string') {
        return error
    }
    return 'Unknown error'
}

export class SkaldClient {
    private readonly baseUrl: string
    private readonly apiKey: string
    private readonly projectId: string

    constructor(config: { baseUrl: string; apiKey: string; projectId: string }) {
        this.baseUrl = config.baseUrl.replace(/\/$/, '')
        this.apiKey = config.apiKey
        this.projectId = config.projectId
    }

    async *chatStream(query: string, options: ChatOptions = {}): AsyncGenerator<SSEEvent> {
        const requestBody = {
            query,
            stream: true,
            ...options,
        }

        let hasReceivedToken = false

        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            const controller = new AbortController()
            const connectTimer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
            let requestAccepted = false

            try {
                let response: Response
                try {
                    response = await fetch(`${this.baseUrl}${buildChatPath(this.projectId)}`, {
                        method: 'POST',
                        headers: {
                            Authorization: `Bearer ${this.apiKey}`,
                            'Content-Type': 'application/json',
                            Accept: 'text/event-stream',
                        },
                        body: JSON.stringify(requestBody),
                        signal: controller.signal,
                    })

                    if (!response.ok) {
                        throw new HttpStatusError(await this.parseHttpError(response), response.status)
                    }
                } finally {
                    clearTimeout(connectTimer)
                }

                // The server accepted the request, so retrying from here would duplicate the chat.
                requestAccepted = true

                const reader = response.body?.getReader()
                if (!reader) {
                    throw new Error('No response body for SSE stream')
                }

                const decoder = new TextDecoder()
                let buffer = ''

                while (true) {
                    const { done, value } = await readWithIdleTimeout(
                        reader,
                        controller,
                        STREAM_IDLE_TIMEOUT_MS,
                        `Response stream idle timeout after ${STREAM_IDLE_TIMEOUT_MS}ms`
                    )
                    if (done) {
                        break
                    }

                    buffer += decoder.decode(value, { stream: true })
                    const lines = buffer.split('\n')
                    buffer = lines.pop() || ''

                    for (const rawLine of lines) {
                        const line = rawLine.trim()
                        if (!line || line.startsWith(':')) {
                            continue
                        }
                        if (!line.startsWith('data:')) {
                            continue
                        }

                        const payload = line.slice(5).trim()
                        if (!payload) {
                            continue
                        }

                        try {
                            const event = JSON.parse(payload) as SSEEvent
                            if (event.type === 'token' && event.content) {
                                hasReceivedToken = true
                            }
                            yield event
                        } catch {
                            yield {
                                type: hasReceivedToken ? 'transport_error' : 'error',
                                content: 'Failed to parse SSE message',
                            }
                            return
                        }
                    }
                }

                if (buffer.trim().startsWith('data:')) {
                    const payload = buffer.trim().slice(5).trim()
                    if (payload) {
                        try {
                            const event = JSON.parse(payload) as SSEEvent
                            if (event.type === 'token' && event.content) {
                                hasReceivedToken = true
                            }
                            yield event
                        } catch {
                            yield {
                                type: hasReceivedToken ? 'transport_error' : 'error',
                                content: 'Failed to parse trailing SSE message',
                            }
                            return
                        }
                    }
                }

                return
            } catch (error) {
                if (requestAccepted || hasReceivedToken) {
                    yield {
                        type: hasReceivedToken ? 'transport_error' : 'error',
                        content: normalizeErrorMessage(error),
                    }
                    return
                }

                const isLastAttempt = attempt === MAX_RETRIES
                if (isLastAttempt || !isRetryableError(error)) {
                    yield {
                        type: 'error',
                        content: normalizeErrorMessage(error),
                    }
                    return
                }

                await sleep(RETRY_DELAYS_MS[attempt - 1])
            }
        }
    }

    async chat(query: string, options: ChatOptions = {}): Promise<ChatResponse> {
        const requestBody = {
            query,
            stream: false,
            ...options,
        }

        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
            let requestAccepted = false

            try {
                try {
                    const response = await fetch(`${this.baseUrl}${buildChatPath(this.projectId)}`, {
                        method: 'POST',
                        headers: {
                            Authorization: `Bearer ${this.apiKey}`,
                            'Content-Type': 'application/json',
                        },
                        body: JSON.stringify(requestBody),
                        signal: controller.signal,
                    })

                    requestAccepted = true

                    if (!response.ok) {
                        requestAccepted = false
                        throw new HttpStatusError(await this.parseHttpError(response), response.status)
                    }

                    return (await response.json()) as ChatResponse
                } finally {
                    clearTimeout(timer)
                }
            } catch (error) {
                const isLastAttempt = attempt === MAX_RETRIES
                if (requestAccepted || isLastAttempt || !isRetryableError(error)) {
                    throw new Error(
                        `Chat request failed after ${attempt} attempt(s): ${normalizeErrorMessage(error)}`
                    )
                }
                await sleep(RETRY_DELAYS_MS[attempt - 1])
            }
        }

        throw new Error('Unreachable state in chat retry loop')
    }

    private async parseHttpError(response: Response): Promise<string> {
        try {
            const data = (await response.json()) as { error?: string }
            return data.error || `HTTP error: ${response.status}`
        } catch {
            return `HTTP error: ${response.status}`
        }
    }
}

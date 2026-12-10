/**
 * External document/embedding HTTP calls must stay bounded even when the *body* read is slow:
 * clearing the abort timer as soon as response headers arrive would leave a hanging body unbounded.
 */

jest.mock('@/settings', () => ({
    ...jest.requireActual('@/settings'),
    EMBEDDING_V2_URL: 'http://embedding-v2.test',
    DATALAB_API_KEY: 'test-datalab-key',
    DOCUMENT_EXTRACTION_PROVIDER: 'datalab',
    DOCLING_SERVICE_URL: 'http://docling.test',
}))

jest.mock('@/lib/s3Utils', () => ({
    generateS3Key: jest.fn(() => 'memos/project-1/memo-1'),
    generatePresignedUrl: jest.fn(async () => 'https://s3.test/doc.pdf'),
}))

import { EmbeddingService } from '@/services/embeddingService'
import { DoclingService } from '@/services/doclingService'
import { DocumentProcessingService } from '@/services/documentProcessingService'

const EXTRACTION_TIMEOUT_MS = 5 * 60 * 1000

const abortError = () => {
    const error = new Error('The operation was aborted')
    error.name = 'AbortError'
    return error
}

/** A promise that rejects with AbortError when `signal` aborts, and never settles otherwise. */
const neverSettles = (signal?: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
        if (!signal) return
        const onAbort = () => reject(abortError())
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
    })

const hangOnBody = (signal?: AbortSignal) =>
    ({
        ok: true,
        status: 200,
        json: () => neverSettles(signal),
        text: () => neverSettles(signal),
    }) as unknown as Response

interface FetchCall {
    url: string
    init: RequestInit
}

const recordingFetch = (handler: (call: FetchCall) => Promise<Response>) => {
    const calls: FetchCall[] = []
    const fetchMock = jest.fn((url: unknown, init: RequestInit = {}) => {
        const call = { url: String(url), init }
        calls.push(call)
        return handler(call)
    })
    return { fetchMock, calls }
}

/** Advance fake timers until `promise` settles (bounded), flushing microtasks for each step. */
const advanceUntilSettled = async (promise: Promise<unknown>, totalMs: number) => {
    let settled = false
    promise.then(
        () => {
            settled = true
        },
        () => {
            settled = true
        }
    )
    await Promise.resolve()
    for (let elapsed = 0; elapsed < totalMs && !settled; elapsed += 1000) {
        await jest.advanceTimersByTimeAsync(1000)
    }
}

describe('external call timeouts', () => {
    const originalFetch = global.fetch
    let fetchMock: jest.Mock

    beforeEach(() => {
        jest.useFakeTimers()
    })

    afterEach(() => {
        global.fetch = originalFetch
        jest.useRealTimers()
        jest.restoreAllMocks()
    })

    describe('embeddingService', () => {
        it('keeps the abort timer armed while a single embedding body hangs', async () => {
            const recorded = recordingFetch(({ init }) => Promise.resolve(hangOnBody(init.signal ?? undefined)))
            fetchMock = recorded.fetchMock
            global.fetch = fetchMock as unknown as typeof fetch

            const pending = EmbeddingService.generateEmbedding(`slow-single-${Date.now()}`, 'storage')
            await advanceUntilSettled(pending, 60000)

            await expect(pending).rejects.toThrow('Embedding service request timed out')
            expect(recorded.calls[0].init.signal?.aborted).toBe(true)
        })

        it('keeps the abort timer armed while a batch embedding body hangs', async () => {
            const recorded = recordingFetch(({ init }) => Promise.resolve(hangOnBody(init.signal ?? undefined)))
            fetchMock = recorded.fetchMock
            global.fetch = fetchMock as unknown as typeof fetch

            const pending = EmbeddingService.generateEmbeddingsBatch(
                [`slow-batch-a-${Date.now()}`, `slow-batch-b-${Date.now()}`],
                'search',
                { useCache: false }
            )
            await advanceUntilSettled(pending, 120000)

            await expect(pending).rejects.toThrow('Batch embedding service request timed out')
            expect(fetchMock).toHaveBeenCalledTimes(1)
            expect(recorded.calls[0].init.signal?.aborted).toBe(true)
        })
    })

    describe('doclingService', () => {
        it('aborts a conversion request whose body never arrives', async () => {
            const recorded = recordingFetch(({ init }) => Promise.resolve(hangOnBody(init.signal ?? undefined)))
            global.fetch = recorded.fetchMock as unknown as typeof fetch

            const pending = DoclingService.sendDocumentForProcessing('project-1', 'memo-1')
            await advanceUntilSettled(pending, EXTRACTION_TIMEOUT_MS + 1000)

            await expect(pending).rejects.toThrow(`Docling conversion timed out after ${EXTRACTION_TIMEOUT_MS}ms`)
            expect(recorded.calls[0].url).toBe('http://docling.test/v1/convert/source')
            expect(recorded.calls[0].init.signal?.aborted).toBe(true)
        })
    })

    describe('documentProcessingService', () => {
        it('aborts a Marker submission whose body never arrives', async () => {
            const recorded = recordingFetch(({ init }) => Promise.resolve(hangOnBody(init.signal ?? undefined)))
            global.fetch = recorded.fetchMock as unknown as typeof fetch

            const pending = DocumentProcessingService.sendDocumentForProcessing('project-1', 'memo-1')
            await advanceUntilSettled(pending, EXTRACTION_TIMEOUT_MS + 1000)

            await expect(pending).rejects.toThrow(
                `Marker API submission timed out after ${EXTRACTION_TIMEOUT_MS}ms`
            )
            expect(recorded.calls).toHaveLength(1)
            expect((recorded.calls[0].init.headers as Record<string, string>)['X-API-Key']).toBe('test-datalab-key')
            expect(recorded.calls[0].init.signal?.aborted).toBe(true)
        })

        it('aborts a hanging status check and keeps polling bounded', async () => {
            const recorded = recordingFetch(({ url, init }) => {
                if (url.endsWith('/api/v1/marker')) {
                    return Promise.resolve({
                        ok: true,
                        status: 200,
                        json: async () => ({
                            success: true,
                            error: null,
                            request_id: 'r1',
                            request_check_url: 'https://www.datalab.to/api/v1/marker/r1',
                        }),
                    } as unknown as Response)
                }
                return Promise.resolve(hangOnBody(init.signal ?? undefined))
            })
            global.fetch = recorded.fetchMock as unknown as typeof fetch

            const pending = DocumentProcessingService.sendDocumentForProcessing('project-1', 'memo-1')
            await advanceUntilSettled(pending, EXTRACTION_TIMEOUT_MS)

            await expect(pending).rejects.toThrow('Marker job status request timed out after 30000ms')
        })

        it('never sends the API key to a status URL outside the provider host', async () => {
            let pollHeaders: Record<string, string> | undefined
            const recorded = recordingFetch(({ url, init }) => {
                if (url.endsWith('/api/v1/marker')) {
                    return Promise.resolve({
                        ok: true,
                        status: 200,
                        json: async () => ({
                            success: true,
                            error: null,
                            request_id: 'r1',
                            request_check_url: 'https://attacker.test/check/r1',
                        }),
                    } as unknown as Response)
                }
                pollHeaders = init.headers as Record<string, string>
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    json: async () => ({ success: true, request_id: 'r1', status: 'complete', markdown: '# md' }),
                } as unknown as Response)
            })
            global.fetch = recorded.fetchMock as unknown as typeof fetch

            const pending = DocumentProcessingService.sendDocumentForProcessing('project-1', 'memo-1')
            await advanceUntilSettled(pending, 30000)

            await expect(pending).resolves.toBe('# md')
            expect((recorded.calls[0].init.headers as Record<string, string>)['X-API-Key']).toBe('test-datalab-key')
            expect(pollHeaders?.['X-API-Key']).toBeUndefined()
        })
    })
})

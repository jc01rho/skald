/**
 * Bounded in-memory RAG caches (used when REDIS_URL is unset) and Redis client retry behaviour.
 */

// jest.setup.ts globally mocks '@/lib/redisClient'; these tests need the real module.
jest.unmock('@/lib/redisClient')

const mockCreateClient = jest.fn()

jest.mock('redis', () => ({ createClient: mockCreateClient }))

const loadRagCache = async () => {
    const mod = await import('@/lib/ragCache')
    // Read the cap through the module object so this file also type-checks against older revisions
    const cap = (mod as unknown as { MEMORY_CACHE_MAX_ENTRIES?: number }).MEMORY_CACHE_MAX_ENTRIES
    expect(typeof cap).toBe('number')
    return { ...mod, cap: cap as number }
}

describe('ragCache in-memory fallback bounds', () => {
    beforeEach(() => {
        jest.resetModules()
        delete process.env.REDIS_URL
    })

    it('never exceeds the cache cap and evicts the least recently used entry', async () => {
        const { cacheResponse, getCachedResponse, getCacheStats, cap } = await loadRagCache()

        for (let i = 0; i < cap + 50; i++) {
            await cacheResponse(`query-${i}`, `response-${i}`)
            expect(getCacheStats().responses).toBeLessThanOrEqual(cap)
        }
        expect(getCacheStats().responses).toBe(cap)
        expect(getCacheStats().backend).toBe('memory')

        // Touch the oldest surviving entry so it becomes the most recently used one
        expect(await getCachedResponse('query-50')).toBe('response-50')

        await cacheResponse('query-overflow', 'response-overflow')

        expect(getCacheStats().responses).toBe(cap)
        expect(await getCachedResponse('query-50')).toBe('response-50')
        expect(await getCachedResponse('query-overflow')).toBe('response-overflow')
        // query-51 is now the least recently used entry and got evicted
        expect(await getCachedResponse('query-51')).toBeNull()
        // The earliest entries were evicted by the overflow
        expect(await getCachedResponse('query-0')).toBeNull()
    })

    it('drops expired entries on insert instead of letting them accumulate', async () => {
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000)

        try {
            const { cacheResponse, getCachedResponse, getCacheStats, cap } = await loadRagCache()

            for (let i = 0; i < cap; i++) {
                await cacheResponse(`stale-${i}`, `response-${i}`, 1_000)
            }
            expect(getCacheStats().responses).toBe(cap)

            nowSpy.mockReturnValue(60_000)
            await cacheResponse('fresh', 'fresh-response')

            expect(getCacheStats().responses).toBe(1)
            expect(await getCachedResponse('fresh')).toBe('fresh-response')
            expect(await getCachedResponse('stale-0')).toBeNull()
        } finally {
            nowSpy.mockRestore()
        }
    })
})

describe('redisClient connection handling', () => {
    beforeEach(() => {
        jest.resetModules()
        mockCreateClient.mockReset()
        process.env.REDIS_URL = 'redis://localhost:6379'
    })

    afterEach(() => {
        delete process.env.REDIS_URL
    })

    it('retries the connect after a failed attempt', async () => {
        const failingClient = {
            connect: jest.fn().mockRejectedValue(new Error('connect failed')),
            quit: jest.fn().mockResolvedValue('OK'),
        }
        const workingClient = {
            connect: jest.fn().mockResolvedValue(undefined),
            get: jest.fn().mockResolvedValue('cached-value'),
            quit: jest.fn().mockResolvedValue('OK'),
        }
        mockCreateClient.mockReturnValueOnce(failingClient).mockReturnValueOnce(workingClient)

        const { redisGet } = require('@/lib/redisClient')

        // withRedisClient swallows the failed connection and reports a miss
        await expect(redisGet('key')).resolves.toBeNull()
        // The next call must retry instead of reusing the broken client
        await expect(redisGet('key')).resolves.toBe('cached-value')

        expect(mockCreateClient).toHaveBeenCalledTimes(2)
        expect(workingClient.get).toHaveBeenCalledWith('key')
    })

    it('reuses a single connection for concurrent and later calls', async () => {
        const client = {
            connect: jest.fn().mockResolvedValue(undefined),
            get: jest.fn().mockResolvedValue('cached-value'),
            quit: jest.fn().mockResolvedValue('OK'),
        }
        mockCreateClient.mockReturnValue(client)

        const { redisGet } = require('@/lib/redisClient')

        const results = await Promise.all([redisGet('a'), redisGet('b'), redisGet('c')])

        expect(results).toEqual(['cached-value', 'cached-value', 'cached-value'])
        expect(mockCreateClient).toHaveBeenCalledTimes(1)
        expect(client.connect).toHaveBeenCalledTimes(1)
    })
})

// this MUST come first to set the environment variables from .env
import '@/settings'

import { logger } from '@/lib/logger'
import { canConnectToPostgres } from '@/lib/postgresClient'
import { canConnectToRedis } from '@/lib/redisClient'

const getModeFromArgs = (): string | null => {
    const args = process.argv.slice(2)

    // check for --mode=value format
    const modeArg = args.find((arg) => arg.startsWith('--mode='))
    if (modeArg) {
        return modeArg.split('=')[1]
    }

    // check for --mode value format
    const modeIndex = args.indexOf('--mode')
    if (modeIndex !== -1 && modeIndex + 1 < args.length) {
        return args[modeIndex + 1]
    }

    return 'express-server'
}

;(async () => {
    await canConnectToPostgres()

    const mode = getModeFromArgs()

    if (mode === 'express-server') {
        await canConnectToRedis()
        const { startExpressServer } = await import('@/expressServer')
        startExpressServer()
    } else if (mode === 'memo-processing-server') {
        const { startMemoProcessingServer } = await import('@/memoProcessingServer')
        startMemoProcessingServer()
    } else if (mode === 'wiki-processing-server') {
        const { startWikiProcessingServer } = await import('@/wikiProcessingServer')
        startWikiProcessingServer()
    } else {
        logger.error({ mode }, 'Invalid mode')
        process.exit(1)
    }
})()

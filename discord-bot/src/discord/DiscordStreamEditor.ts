import { Message } from 'discord.js'
import { logger } from '../logger.js'

export class DiscordStreamEditor {
    private message: Message
    private extraMessages: Message[] = []
    private buffer: string = ''
    private lastEditTime: number = 0
    private timer: NodeJS.Timeout | null = null
    private isFinalized: boolean = false
    private editChain: Promise<void> = Promise.resolve()

    private readonly THROTTLE_MS = 400
    private readonly MAX_LENGTH = 1900
    private readonly STREAMING_PREFIX = '⏳ 답변을 스트리밍하는 중입니다. 아래 내용이 실시간으로 이어집니다.\n\n'
    private readonly STREAMING_CURSOR = '▌'
    // Model output must never ping @everyone/@here/roles; the replied user is still mentioned as before.
    private readonly ALLOWED_MENTIONS = { parse: [] } as const

    constructor(message: Message) {
        this.message = message
    }

    append(text: string): void {
        if (this.isFinalized) {
            throw new Error('Cannot append to finalized message')
        }

        this.buffer += text
        this.scheduleEdit()
    }

    private scheduleEdit(): void {
        if (this.timer !== null) {
            return
        }

        const now = Date.now()
        const timeSinceLastEdit = now - this.lastEditTime
        const timeToWait = Math.max(0, this.THROTTLE_MS - timeSinceLastEdit)

        this.timer = setTimeout(async () => {
            this.timer = null
            try {
                await this.performEdit()
            } catch (error) {
                logger.error({ error }, 'Failed to edit message')
                // Retry after a short delay if not finalized
                if (!this.isFinalized) {
                    this.scheduleEdit()
                }
            }
        }, timeToWait)
    }

    private async performEdit(): Promise<void> {
        const nextEdit = this.editChain
            .catch(() => undefined)
            .then(async () => {
                const chunks = this.formatChunks()

                if (chunks.length === 0) {
                    return
                }

                await this.syncMessages(chunks)
                this.lastEditTime = Date.now()
            })

        this.editChain = nextEdit
        await nextEdit
    }

    private splitMessage(text: string): string[] {
        const normalized = text.trim()
        if (!normalized) {
            return []
        }

        if (normalized.length <= this.MAX_LENGTH) {
            return [normalized]
        }

        const chunks: string[] = []
        const lines = normalized.split('\n')
        let current = ''

        for (const line of lines) {
            const candidate = current ? `${current}\n${line}` : line
            if (candidate.length <= this.MAX_LENGTH) {
                current = candidate
                continue
            }

            if (current) {
                chunks.push(current)
                current = ''
            }

            if (line.length <= this.MAX_LENGTH) {
                current = line
                continue
            }

            for (let start = 0; start < line.length; start += this.MAX_LENGTH) {
                chunks.push(line.slice(start, start + this.MAX_LENGTH))
            }
        }

        if (current) {
            chunks.push(current)
        }

        return chunks
    }

    private formatChunks(): string[] {
        if (this.isFinalized) {
            return this.splitMessage(this.buffer)
        }

        return this.formatStreamingPreviewChunks()
    }

    private formatStreamingPreviewChunks(): string[] {
        const normalized = this.buffer.trim()
        if (!normalized) {
            return []
        }

        const streamingText = `${normalized}${this.STREAMING_CURSOR}`
        const firstChunkLimit = this.MAX_LENGTH - this.STREAMING_PREFIX.length

        if (firstChunkLimit <= 0) {
            return this.splitMessage(streamingText)
        }

        const firstChunkContent = streamingText.slice(0, firstChunkLimit)
        const remaining = streamingText.slice(firstChunkLimit)
        const chunks = [`${this.STREAMING_PREFIX}${firstChunkContent}`]

        for (let start = 0; start < remaining.length; start += this.MAX_LENGTH) {
            chunks.push(remaining.slice(start, start + this.MAX_LENGTH))
        }

        return chunks
    }

    private async syncMessages(chunks: string[]): Promise<void> {
        await this.message.edit({ content: chunks[0], allowedMentions: this.ALLOWED_MENTIONS })

        for (let index = 1; index < chunks.length; index++) {
            const targetIndex = index - 1
            const existing = this.extraMessages[targetIndex]

            if (existing) {
                await existing.edit({ content: chunks[index], allowedMentions: this.ALLOWED_MENTIONS })
                continue
            }

            const created = await this.message.reply({
                content: chunks[index],
                allowedMentions: this.ALLOWED_MENTIONS,
            })
            this.extraMessages.push(created)
        }

        if (this.extraMessages.length > chunks.length - 1) {
            const staleMessages = this.extraMessages.splice(chunks.length - 1)
            for (const stale of staleMessages) {
                try {
                    await stale.delete()
                } catch (error) {
                    logger.warn({ error }, 'Failed to delete stale streaming message')
                }
            }
        }
    }

    async finalize(finalContent?: string): Promise<void> {
        if (this.isFinalized) {
            return
        }

        if (typeof finalContent === 'string') {
            this.buffer = finalContent
        }

        this.isFinalized = true

        if (this.timer !== null) {
            clearTimeout(this.timer)
            this.timer = null
        }

        try {
            await this.performEdit()
        } catch (error) {
            logger.error({ error }, 'Failed to finalize message')
            throw new Error('Failed to finalize streaming message')
        }
    }

    async showError(error: string): Promise<void> {
        if (this.isFinalized) {
            // The answer is already published; posting a separate message keeps it intact.
            logger.error({ error }, 'Streaming error after finalize; posting error as a separate message')
            try {
                await this.message.reply({
                    content: this.formatErrorMessage(error),
                    allowedMentions: this.ALLOWED_MENTIONS,
                })
            } catch (replyError) {
                logger.error({ replyError }, 'Failed to post post-finalize error message')
            }
            return
        }

        this.isFinalized = true
        this.buffer = ''

        if (this.timer !== null) {
            clearTimeout(this.timer)
            this.timer = null
        }

        const errorMessage = this.formatErrorMessage(error)

        try {
            const nextEdit = this.editChain
                .catch(() => undefined)
                .then(async () => {
                    await this.message.edit({ content: errorMessage, allowedMentions: this.ALLOWED_MENTIONS })

                    if (this.extraMessages.length > 0) {
                        const staleMessages = this.extraMessages.splice(0)
                        for (const stale of staleMessages) {
                            try {
                                await stale.delete()
                            } catch (deleteError) {
                                logger.warn({ deleteError }, 'Failed to delete stale error message chunk')
                            }
                        }
                    }
                })

            this.editChain = nextEdit
            await nextEdit
        } catch (editError) {
            logger.error({ editError }, 'Failed to show error message')
        }
    }

    private formatErrorMessage(error: string): string {
        return `❌ Error: ${error.slice(0, 1800)}`
    }

    private readonly SEARCHING_PREFIX =
        '🔎 질문을 접수했고 관련 문서를 먼저 확인하는 중입니다. 곧 자세한 답변을 이어서 보여드릴게요.\n\n'
    private readonly GENERATING_PREFIX = '⏳ 관련 문서 확인이 끝나 자세한 답변을 생성하는 중입니다.\n\n'
    private readonly PREVIEW_PREFIX = '💬 **미리보기 답변**\n'

    private previewContent: string | null = null

    async showStatus(status: 'searching' | 'generating'): Promise<void> {
        if (this.isFinalized) {
            return
        }

        const prefix = status === 'searching' ? this.SEARCHING_PREFIX : this.GENERATING_PREFIX

        try {
            const nextEdit = this.editChain
                .catch(() => undefined)
                .then(async () => {
                    const displayContent = this.previewContent
                        ? `${this.PREVIEW_PREFIX}${this.previewContent}\n\n${prefix}`
                        : prefix
                    await this.message.edit({ content: displayContent, allowedMentions: this.ALLOWED_MENTIONS })
                    this.lastEditTime = Date.now()
                })

            this.editChain = nextEdit
            await nextEdit
        } catch (editError) {
            logger.error({ editError }, 'Failed to show status message')
        }
    }

    async setPreview(content: string): Promise<void> {
        if (this.isFinalized) {
            return
        }

        this.previewContent = content

        try {
            const nextEdit = this.editChain
                .catch(() => undefined)
                .then(async () => {
                    const displayContent = `${this.PREVIEW_PREFIX}${content}\n\n${this.SEARCHING_PREFIX}`
                    await this.message.edit({ content: displayContent, allowedMentions: this.ALLOWED_MENTIONS })
                    this.lastEditTime = Date.now()
                })

            this.editChain = nextEdit
            await nextEdit
        } catch (editError) {
            logger.error({ editError }, 'Failed to set preview content')
        }
    }
}

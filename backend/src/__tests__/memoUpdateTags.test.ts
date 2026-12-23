import { Request, Response } from 'express'
import { updateMemo } from '../api/memo'
import { DI } from '../di'
import { MemoTag } from '../entities/MemoTag'
import { sha256 } from '../lib/hashUtils'

jest.mock('../lib/logger', () => ({
    logger: {
        error: jest.fn(),
        warn: jest.fn(),
        info: jest.fn(),
        debug: jest.fn(),
    },
}))

jest.mock('../lib/createMemoUtils', () => {
    const actual = jest.requireActual('../lib/createMemoUtils')
    return {
        ...actual,
        sendMemoForAsyncProcessing: jest.fn(),
    }
})

const OLD_CONTENT = 'old content'
const NEW_CONTENT = 'new content that differs'

describe('updateMemo tags', () => {
    let storedTags: string[]

    beforeEach(() => {
        storedTags = ['old-a', 'old-b']

        const fakeEm = {
            begin: jest.fn(),
            commit: jest.fn(),
            rollback: jest.fn(),
            persistAndFlush: jest.fn(),
            create: jest.fn((entity: unknown, data: object) => ({ ...data, entity })),
            persist: jest.fn((value: unknown) => {
                for (const row of [value].flat() as { entity?: unknown; tag?: string }[]) {
                    if (row.entity === MemoTag) storedTags.push(row.tag as string)
                }
            }),
            nativeDelete: jest.fn(async (entity: unknown) => {
                if (entity === MemoTag) storedTags = []
            }),
        }
        const memo = {
            uuid: 'memo-1',
            processing_status: 'processed',
            title: 'memo title',
            content_hash: sha256(OLD_CONTENT),
            content_length: OLD_CONTENT.length,
            updated_at: new Date('2025-01-01T00:00:00.000Z'),
        }

        DI.em = {
            getConnection: () => ({ execute: jest.fn(async () => []) }),
            fork: () => fakeEm,
        } as unknown as typeof DI.em
        DI.memos = { findOne: jest.fn(async () => memo) } as unknown as typeof DI.memos
        DI.memoContents = {
            findOne: jest.fn(async () => ({ uuid: 'memo-content-1', content: OLD_CONTENT })),
        } as unknown as typeof DI.memoContents
    })

    const patch = async (body: Record<string, unknown>) => {
        const res = { status: jest.fn(), json: jest.fn() }
        res.status.mockReturnValue(res)
        await updateMemo(
            {
                params: { id: 'memo-1' },
                query: {},
                body,
                context: { requestUser: { project: { uuid: 'project-1' } } },
            } as unknown as Request,
            res as unknown as Response
        )
        expect(res.status).toHaveBeenCalledWith(200)
    }

    it('stores the sent tags when the content changes', async () => {
        await patch({ content: NEW_CONTENT, tags: ['devcenter', 'ENTERPRISE'] })

        expect(storedTags).toEqual(['devcenter', 'ENTERPRISE'])
    })

    it('keeps the existing tags when the content changes without tags', async () => {
        await patch({ content: NEW_CONTENT })

        expect(storedTags).toEqual(['old-a', 'old-b'])
    })

    it('replaces the tags when only the tags differ', async () => {
        await patch({ content: OLD_CONTENT, tags: ['new'] })

        expect(storedTags).toEqual(['new'])
    })

    it('removes every tag when an empty list is sent', async () => {
        await patch({ tags: [] })

        expect(storedTags).toEqual([])
    })
})

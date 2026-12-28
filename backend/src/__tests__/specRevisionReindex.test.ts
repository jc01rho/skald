import { createHash } from 'crypto'
import { EntityManager } from '@mikro-orm/postgresql'
import { Memo } from '@/entities/Memo'
import { MemoContent } from '@/entities/MemoContent'
import { Project } from '@/entities/Project'
import { SpecRevision } from '@/entities/SpecRevision'
import { SpecSource } from '@/entities/SpecSource'
import { sendMemoForAsyncProcessing } from '@/lib/createMemoUtils'
import { canonicalJson, SpecRevisionService, StageAndPublishInput } from '@/services/specRevisionService'

jest.mock('@/lib/createMemoUtils', () => ({
    ...jest.requireActual('@/lib/createMemoUtils'),
    sendMemoForAsyncProcessing: jest.fn(),
}))

const enqueue = sendMemoForAsyncProcessing as jest.MockedFunction<typeof sendMemoForAsyncProcessing>
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const sha256Json = (value: unknown) => sha256(canonicalJson(value))

const PROJECT_ID = '8ec25f25-3d26-4b85-a465-88bd69298117'
const CONTENT = '# 이슈 목록 조회\n\n## 버전 별 의견\n\n### 2701.1\n- 필터 순서 변경'

function publishInput(): StageAndPublishInput {
    const source = {
        source_key: 'spms:function:197',
        source_system: 'spms',
        source_type: 'function',
        immutable_source_id: '197',
        title: '이슈 목록 조회',
        code: 'SVR-ISSUE-LIST-R',
        source_url: null,
        status: 'completed',
        aliases: [],
    }
    const memo = {
        memo_uuid: null,
        client_reference_id: 'SVR-ISSUE-LIST-R',
        title: source.title,
        content: CONTENT,
        metadata: {},
        source: 'spms',
    }
    const payload = { id: 197 }
    return {
        project_id: PROJECT_ID,
        idempotency_key: 'revision-2',
        source,
        revision: {
            source_revision: '2212.1:2',
            source_updated_at: '2026-12-17T06:28:46.918Z',
            parser_version: '1',
            extractor_version: '1',
            schema_version: '1',
            canonical_payload: payload,
            source_payload_hash: sha256Json(payload),
            content_hash: sha256(CONTENT),
            metadata_hash: sha256Json(memo.metadata),
            relation_hash: sha256Json([]),
            claim_hash: sha256Json([]),
            relation_input_hash: sha256Json({
                source,
                memo_title: memo.title,
                memo_metadata: memo.metadata,
                relations: [],
            }),
        },
        memo,
        relations: [],
        claims: [],
        expected_relation_count: 0,
        expected_relation_hash: sha256Json([]),
        expected_claim_count: 0,
        expected_claim_hash: sha256Json([]),
    }
}

function harness(options: { memo?: Record<string, unknown>; replay?: Record<string, unknown> }) {
    const events: string[] = []
    const memo = options.memo ?? null
    const source = memo && { uuid: 'source-1', spec_id: 'spms:function:197', memo, memo_reference_id: 'SVR-ISSUE-LIST-R' }
    const inserted: Record<string, any>[] = []
    const transaction = Object.assign(
        (table: string) => {
            const builder: Record<string, any> = {
                where: () => builder,
                whereRaw: () => builder,
                first: async () => (table === 'skald_project' ? { uuid: PROJECT_ID } : inserted.at(-1)),
                insert: async (row: Record<string, unknown>) => void inserted.push(row),
                update: async () => 0,
            }
            return builder
        },
        { raw: async () => undefined }
    )
    const em: Record<string, any> = {
        begin: async () => undefined,
        commit: async () => void events.push('commit'),
        rollback: async () => void events.push('rollback'),
        isInTransaction: () => true,
        transactional: (run: (em: unknown) => unknown) => run(em),
        getTransactionContext: () => transaction,
        findOneOrFail: async () => ({ uuid: PROJECT_ID }),
        findOne: async (entity: unknown) => {
            if (entity === SpecSource) return source
            if (entity === SpecRevision) return options.replay ?? null
            if (entity === Memo) return memo
            if (entity === MemoContent) return memo && { content: 'old' }
            throw new Error('unexpected entity')
        },
        populate: async () => undefined,
        create: (_entity: unknown, data: object) => ({ ...data }),
        persist: () => undefined,
        flush: async () => undefined,
        getReference: (_entity: unknown, uuid: string) => ({ uuid }),
    }
    const root = {
        fork: () => em,
        getConnection: () => ({ execute: async () => [{ revision_id: 'persisted' }] }),
    } as unknown as EntityManager
    const service = new SpecRevisionService(root)
    jest.spyOn(service as any, 'resolveUnresolvedRelations').mockResolvedValue(undefined)
    jest.spyOn(service as any, 'ensureCanonicalRelations').mockResolvedValue(undefined)
    enqueue.mockImplementation(async () => void events.push('enqueue'))
    return { events, publish: () => service.stageAndPublish({ uuid: PROJECT_ID } as Project, publishInput()) }
}

const processedMemo = (contentHash: string) => ({
    uuid: 'memo-1',
    content_hash: contentHash,
    title: '이슈 목록 조회',
    processing_status: 'processed',
})

describe('SpecRevisionService.stageAndPublish search re-indexing', () => {
    beforeEach(() => enqueue.mockReset())

    it('re-queues an existing memo after commit when its content changed', async () => {
        const memo = processedMemo(sha256('old'))
        const { events, publish } = harness({ memo })

        await publish()

        expect(events).toEqual(['commit', 'enqueue'])
        expect(enqueue).toHaveBeenCalledWith(memo)
        expect(memo).toMatchObject({ processing_status: 'received', content_hash: sha256(CONTENT) })
    })

    it('queues a newly created memo', async () => {
        const { events, publish } = harness({})

        await publish()

        expect(events).toEqual(['commit', 'enqueue'])
    })

    it('leaves the search index alone when only metadata changed', async () => {
        const memo = processedMemo(sha256(CONTENT))
        const { events, publish } = harness({ memo })

        await publish()

        expect(events).toEqual(['commit'])
        expect(memo.processing_status).toBe('processed')
    })

    it('re-indexes when only the title changed, because chunk embeddings include it', async () => {
        const memo = { ...processedMemo(sha256(CONTENT)), title: '예전 제목' }
        const { events, publish } = harness({ memo })

        await publish()

        expect(events).toEqual(['commit', 'enqueue'])
        expect(memo.processing_status).toBe('received')
    })

    it('does not queue an idempotent replay', async () => {
        const { revision } = publishInput()
        const { events, publish } = harness({
            memo: processedMemo(sha256('old')),
            replay: {
                uuid: 'revision-uuid',
                payload_hash: revision.source_payload_hash,
                canonical_hash: revision.relation_input_hash,
            },
        })

        await expect(publish()).resolves.toMatchObject({ idempotent_replay: true })
        expect(events).toEqual(['commit'])
    })

    it('keeps the published revision and the received status when the queue is unavailable', async () => {
        const memo = processedMemo(sha256('old'))
        const { publish } = harness({ memo })
        enqueue.mockRejectedValue(new Error('broker down'))

        await expect(publish()).resolves.toMatchObject({ status: 'published' })
        expect(memo.processing_status).toBe('received')
    })
})

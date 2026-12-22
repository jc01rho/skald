import { EntityManager } from '@mikro-orm/postgresql'
import { Project } from '@/entities/Project'
import { SpecRevisionService } from '@/services/specRevisionService'

const project = { uuid: 'project-1' } as Project

const stored = (revisionNumber: number, detail: string) => ({
    revision_id: `revision-${revisionNumber}`,
    revision_number: revisionNumber,
    created_at: `2026-12-0${revisionNumber}T00:00:00.000Z`,
    content: `# 이슈 목록 조회\n\n${detail}`,
    metadata: { _source_updated_at: `2026-12-0${revisionNumber}T00:00:00.000Z`, _canonical_payload: { id: 197, detail } },
})

// Revision 4 is missing on purpose: the default "from" is the closest older revision, not to - 1.
const REVISIONS = [stored(5, '현재'), stored(3, '이전'), stored(1, '최초')]

function service() {
    const execute = jest.fn(async (sql: string, params: unknown[]) => {
        expect(params.slice(0, 2)).toEqual(['project-1', 'source-1'])
        const bound = Number(params[2])
        const matches = sql.includes('r.revision_number < ?')
            ? REVISIONS.filter((revision) => revision.revision_number < bound)
            : REVISIONS.filter((revision) => revision.revision_number === bound)
        return matches.slice(0, 1)
    })
    const instance = new SpecRevisionService({ getConnection: () => ({ execute }) } as unknown as EntityManager)
    jest.spyOn(instance, 'exact').mockResolvedValue({
        uuid: 'source-1',
        spec_id: 'spms:function:197',
        title: '이슈 목록 조회',
        revision_id: 'revision-5',
        revision_number: 5,
    } as never)
    return instance
}

describe('SpecRevisionService.compareRevisions', () => {
    it('compares the active revision with the closest older one by default', async () => {
        const result = await service().compareRevisions(project, 'SVR-ISSUE-LIST-R')

        expect(result).toEqual({
            spec_id: 'spms:function:197',
            title: '이슈 목록 조회',
            from: {
                revision_id: 'revision-3',
                revision_number: 3,
                created_at: '2026-12-03T00:00:00.000Z',
                source_updated_at: '2026-12-03T00:00:00.000Z',
            },
            to: {
                revision_id: 'revision-5',
                revision_number: 5,
                created_at: '2026-12-05T00:00:00.000Z',
                source_updated_at: '2026-12-05T00:00:00.000Z',
            },
            changed_fields: [{ field: 'detail', before: '이전', after: '현재' }],
            content_changed: true,
            before_content: '# 이슈 목록 조회\n\n이전',
            after_content: '# 이슈 목록 조회\n\n현재',
        })
    })

    it('compares the explicitly requested revisions', async () => {
        const result = await service().compareRevisions(project, 'SVR-ISSUE-LIST-R', 1, 3)

        expect([result.from.revision_number, result.to.revision_number]).toEqual([1, 3])
        expect(result.changed_fields).toEqual([{ field: 'detail', before: '최초', after: '이전' }])
    })

    it.each([
        ['an unknown from', 4, undefined],
        ['an unknown to', undefined, 4],
        ['no older revision', undefined, 1],
    ])('answers 404 for %s', async (_case, from, to) => {
        await expect(service().compareRevisions(project, 'SVR-ISSUE-LIST-R', from, to)).rejects.toMatchObject({
            code: 'REVISION_NOT_FOUND',
            status: 404,
        })
    })
})

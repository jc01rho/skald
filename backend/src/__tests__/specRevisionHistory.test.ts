import { EntityManager } from '@mikro-orm/postgresql'
import { Project } from '@/entities/Project'
import { SpecRevisionService } from '@/services/specRevisionService'

const project = { uuid: 'project-1' } as Project

const row = (revisionNumber: number) => ({
    revision_id: `revision-${revisionNumber}`,
    revision_number: revisionNumber,
    title: '이슈 목록 조회',
    created_at: '2026-12-17T06:28:46.918Z',
    content_hash: `hash-${revisionNumber}`,
    source_revision: `2212.1:${revisionNumber}`,
    source_updated_at: '2026-12-17T06:28:46.918Z',
    source_version: '2212.1',
    latest_change_version: '2701.1',
})

function serviceReturning(rows: unknown[]) {
    const execute = jest.fn().mockResolvedValue(rows)
    const service = new SpecRevisionService({ getConnection: () => ({ execute }) } as unknown as EntityManager)
    jest.spyOn(service, 'exact').mockResolvedValue({
        uuid: 'source-1',
        spec_id: 'spms:function:197',
        title: '이슈 목록 조회',
        revision_id: 'revision-3',
    } as never)
    return { service, execute }
}

describe('SpecRevisionService.revisions', () => {
    it('lists the revisions of the resolved source and marks the active one', async () => {
        const { service, execute } = serviceReturning([row(3), row(2)])

        const result = await service.revisions(project, 'SVR-ISSUE-LIST-R', 2)

        expect(result).toEqual({
            spec_id: 'spms:function:197',
            title: '이슈 목록 조회',
            active_revision_id: 'revision-3',
            revisions: [
                { ...row(3), is_active: true },
                { ...row(2), is_active: false },
            ],
            complete: true,
        })
        expect(execute.mock.calls[0][1]).toEqual(['project-1', 'source-1', 3])
    })

    it('drops the look-ahead row and reports an incomplete page when more revisions remain', async () => {
        const { service } = serviceReturning([row(3), row(2), row(1)])

        const result = await service.revisions(project, 'SVR-ISSUE-LIST-R', 2)

        expect(result.revisions.map((revision) => revision.revision_number)).toEqual([3, 2])
        expect(result.complete).toBe(false)
    })

    it('continues below the exclusive revision bound', async () => {
        const { service, execute } = serviceReturning([row(1)])

        await service.revisions(project, 'SVR-ISSUE-LIST-R', 2, 2)

        const [sql, params] = execute.mock.calls[0]
        expect(sql).toContain('r.revision_number < ?')
        expect(params).toEqual(['project-1', 'source-1', 2, 3])
    })
})

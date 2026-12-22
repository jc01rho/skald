import { diffCanonicalPayload } from '@/services/specRevisionService'

describe('diffCanonicalPayload', () => {
    it('reports changed, added and removed fields in field order', () => {
        const before = { detail: 'old', removed: 'gone', unchanged: 1 }
        const after = { unchanged: 1, detail: 'new', added: ['2701.1'] }

        expect(diffCanonicalPayload(before, after)).toEqual([
            { field: 'added', before: null, after: ['2701.1'] },
            { field: 'detail', before: 'old', after: 'new' },
            { field: 'removed', before: 'gone', after: null },
        ])
    })

    it('ignores key order inside nested values but not array order', () => {
        const before = { product: { id: 1, name: 'Enterprise' }, comments: ['a', 'b'] }
        const after = { product: { name: 'Enterprise', id: 1 }, comments: ['b', 'a'] }

        expect(diffCanonicalPayload(before, after).map((change) => change.field)).toEqual(['comments'])
    })

    it('ignores the bookkeeping fields every CMS save touches', () => {
        const before = { date_updated: '2026-12-01', user_updated: 'a' }
        const after = { date_updated: '2026-12-17', user_updated: 'b' }

        expect(diffCanonicalPayload(before, after)).toEqual([])
    })
})

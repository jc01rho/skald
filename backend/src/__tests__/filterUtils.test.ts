import { buildFilterConditions, MemoFilter } from '../lib/filterUtils'

const tagsFilter = (operator: 'in' | 'not_in', value: string[]): MemoFilter => ({
    field: 'tags',
    operator,
    value,
    filter_type: 'native_field',
})

describe('buildFilterConditions tag filters', () => {
    it('excludes a memo when any forbidden tag exists', () => {
        const result = buildFilterConditions([tagsFilter('not_in', ['private', 'draft'])])

        expect(result.whereConditions).toEqual([
            expect.stringContaining('NOT EXISTS ('),
        ])
        expect(result.whereConditions[0]).toContain('skald_memotag.tag = ANY(ARRAY[?, ?]::text[])')
        expect(result.whereConditions[0]).not.toContain('!= ALL')
        expect(result.params).toEqual(['private', 'draft'])
    })

    it('uses NOT EXISTS for an empty forbidden tag list', () => {
        const result = buildFilterConditions([tagsFilter('not_in', [])])

        expect(result.whereConditions).toHaveLength(1)
        expect(result.whereConditions[0]).toContain('NOT EXISTS (')
        expect(result.whereConditions[0]).toContain('skald_memotag.tag = ANY(ARRAY[]::text[])')
        expect(result.params).toEqual([])
    })

    it('makes an empty included tag list match nothing', () => {
        expect(buildFilterConditions([tagsFilter('in', [])])).toEqual({
            whereConditions: ['FALSE'],
            params: [],
        })
    })
})

describe('buildFilterConditions list and product filters', () => {
    it('binds one placeholder per value, because the driver expands a bound array into a comma list', () => {
        const filter = (operator: 'in' | 'not_in'): MemoFilter => ({
            field: 'source',
            operator,
            value: ['jira', 'devcenter'],
            filter_type: 'native_field',
        })

        expect(buildFilterConditions([filter('in'), filter('not_in')])).toEqual({
            whereConditions: [
                'skald_memo.source = ANY(ARRAY[?, ?]::text[])',
                'skald_memo.source != ALL(ARRAY[?, ?]::text[])',
            ],
            params: ['jira', 'devcenter', 'jira', 'devcenter'],
        })
    })

    it('reads the product id of SPMS function specs from the nested product object', () => {
        const { whereConditions, params } = buildFilterConditions([
            { field: 'product_id', operator: 'eq', value: 'sparrow', filter_type: 'custom_metadata' },
        ])

        expect(whereConditions[0]).toContain("metadata->'product'->>'product_id'")
        expect(params).toEqual(['sparrow'])
    })
})

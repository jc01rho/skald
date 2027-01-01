const mockExecute = jest.fn()

jest.mock('@/di', () => ({ DI: { em: { getConnection: () => ({ execute: mockExecute }) } } }))

import { getTitleAndSummaryAndContentForMemoList } from '../queries/memo'

describe('getTitleAndSummaryAndContentForMemoList', () => {
    beforeEach(() => mockExecute.mockReset().mockResolvedValue([]))

    it('does not read the whole project when the search found no memo', async () => {
        await expect(getTitleAndSummaryAndContentForMemoList('project', [])).resolves.toEqual(new Map())
        expect(mockExecute).not.toHaveBeenCalled()
    })

    it('reads only the requested memos and maps them by uuid', async () => {
        mockExecute.mockResolvedValue([
            {
                uuid: 'memo-b', title: 'B', summary: null, content: 'body',
                source_url: 'https://example.com/doc', source: 'spms', submission_id: null,
                doc_type: 'functions', client_reference_id: 'ABC-DEF-R', spec_disposition: 'quarantined', archived: false,
            },
        ])

        const memos = await getTitleAndSummaryAndContentForMemoList('project', ['memo-a', 'memo-b'])

        const [sql, params] = mockExecute.mock.calls[0]
        expect(sql).toMatch(/uuid IN \(\s*\?\s*,\s*\?\s*\)/)
        expect(params).toEqual(['project', 'memo-a', 'memo-b'])
        expect([...memos.keys()]).toEqual(['memo-b'])
        expect(memos.get('memo-b')).toMatchObject({
            title: 'B', content: 'body', source: 'spms', doc_type: 'functions', client_reference_id: 'ABC-DEF-R',
            source_url: 'https://example.com/doc', spec_disposition: 'quarantined', archived: false,
        })
    })
})

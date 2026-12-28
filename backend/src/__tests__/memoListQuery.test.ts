const execute = jest.fn()

jest.mock('@/di', () => ({ DI: { em: { getConnection: () => ({ execute }) } } }))

import { getTitleAndSummaryAndContentForMemoList } from '../queries/memo'

describe('getTitleAndSummaryAndContentForMemoList', () => {
    beforeEach(() => execute.mockReset().mockResolvedValue([]))

    it('does not read the whole project when the search found no memo', async () => {
        await expect(getTitleAndSummaryAndContentForMemoList('project', [])).resolves.toEqual(new Map())
        expect(execute).not.toHaveBeenCalled()
    })

    it('limits the query to the requested memos', async () => {
        await getTitleAndSummaryAndContentForMemoList('project', ['memo-a', 'memo-b'])

        const [sql, params] = execute.mock.calls[0]
        expect(sql).toContain('skald_memo.uuid IN (?, ?)')
        expect(params).toEqual(['project', 'memo-a', 'memo-b'])
    })
})

import { DI } from '@/di'
import { buildMemoSourceUrl } from '@/lib/memoSourceUrl'

export type MemoProperties = {
    title: string
    summary: string
    content: string
    source_url: string
    source: string | null
    doc_type: string | null
    client_reference_id: string | null
    spec_disposition: string | null
    archived: boolean
}

export const getTitleAndSummaryAndContentForMemoList = async (
    projectUuid: string,
    memoUuids: string[]
): Promise<Map<string, MemoProperties>> => {
    // An empty list means the search found nothing. Without this, the query lost its uuid condition and
    // read every memo of the project with its content, which also exhausted the shared memory of Postgres.
    if (memoUuids.length === 0) {
        return new Map()
    }

    const placeholders = memoUuids.map(() => '?').join(', ')
    const params = [projectUuid, ...memoUuids]
    const memoProperties = await DI.em.getConnection().execute<
        {
            uuid: string
            title: string
            summary: string | null
            content: string | null
            source_url: string | null
            source: string | null
            doc_type: string | null
            client_reference_id: string | null
            spec_disposition: string | null
            archived: boolean
            submission_id: string | null
        }[]
    >(
        `
        SELECT skald_memo.uuid, skald_memo.title, skald_memosummary.summary, skald_memocontent.content,
               COALESCE(NULLIF(skald_memo.metadata->>'source_url', ''), skald_memo.metadata->>'notion_url') AS source_url,
               COALESCE(skald_memo.metadata->>'doc_type', skald_memo.metadata->>'documentType',
                        skald_memo.metadata->>'document_type', skald_memo.source) AS doc_type,
               skald_memo.client_reference_id, skald_memo.archived,
               CASE WHEN skald_memo.source = 'spms' THEN (
                   SELECT disposition FROM skald_spec_lifecycle_event e
                   WHERE e.project_id = skald_memo.project_id AND e.memo_id = skald_memo.uuid
                   ORDER BY observed_at DESC, created_at DESC LIMIT 1
               ) END AS spec_disposition,
               skald_memo.source,
               skald_memo.metadata->>'submission_id' AS submission_id
        FROM skald_memo
        LEFT JOIN skald_memosummary ON skald_memo.uuid = skald_memosummary.memo_id
        LEFT JOIN skald_memocontent ON skald_memo.uuid = skald_memocontent.memo_id
        WHERE skald_memo.project_id = ? AND skald_memo.uuid IN (${placeholders})
    `,
        params
    )

    const memoPropertiesMap = new Map<string, MemoProperties>()
    for (const memoProperty of memoProperties) {
        memoPropertiesMap.set(memoProperty.uuid, {
            title: memoProperty.title,
            source: memoProperty.source,
            doc_type: memoProperty.doc_type,
            client_reference_id: memoProperty.client_reference_id,
            spec_disposition: memoProperty.spec_disposition,
            archived: memoProperty.archived,
            summary: memoProperty.summary || '',
            content: memoProperty.content || '',
            source_url: buildMemoSourceUrl({
                projectUuid,
                memoUuid: memoProperty.uuid,
                sourceUrl: memoProperty.source_url,
                source: memoProperty.source,
                submissionId: memoProperty.submission_id,
            }),
        })
    }

    return memoPropertiesMap
}

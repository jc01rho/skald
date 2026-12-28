import { Project } from '@/entities/Project'
import { buildFilterConditions, MemoFilter } from '@/lib/filterUtils'
import { DI } from '@/di'
import { EMBEDDING_V2_DIMENSION, VECTOR_SEARCH_TOP_K } from '@/settings'
import { Operator } from '@/lib/filterUtils'
import { applyEnhancedRanking, RankedResult } from '@/lib/searchRanking'
import { Memo } from '@/entities/Memo'
import { cacheSearchResults, getCachedSearchResults } from '@/lib/ragCache'

export interface MemoChunkWithDistance {
    chunk: {
        uuid: string
        chunk_content: string
        chunk_index: number
        embedding: number[]
        memo_uuid: string
        project_uuid: string
    }
    distance: number
}

export interface MemoChunkWithDistanceAndScore extends MemoChunkWithDistance {
    final_score: number
    ranking_factors?: {
        vector_similarity: number
        recency_boost: number
        metadata_boost: number
        content_type_boost: number
    }
}

interface FieldFilterDefinition {
    getWhereClause: (field: string) => string
    getFormattedValue: (value: any) => any
}

export const filterByOperator: Record<Operator, FieldFilterDefinition> = {
    eq: {
        getWhereClause: (field: string) => `${field} = ?`,
        getFormattedValue: (value: any) => value,
    },
    neq: {
        getWhereClause: (field: string) => `${field} != ?`,
        getFormattedValue: (value: any) => value,
    },
    contains: {
        getWhereClause: (field: string) => `${field} ILIKE ?`,
        getFormattedValue: (value: any) => `%${value}%`,
    },
    startswith: {
        getWhereClause: (field: string) => `${field} LIKE ?`,
        getFormattedValue: (value: any) => `${value}%`,
    },
    endswith: {
        getWhereClause: (field: string) => `${field} LIKE ?`,
        getFormattedValue: (value: any) => `%${value}`,
    },
    in: {
        getWhereClause: (field: string) => `${field} = ANY(?)`,
        getFormattedValue: (value: any) => value,
    },
    not_in: {
        getWhereClause: (field: string) => `${field} != ALL(?)`,
        getFormattedValue: (value: any) => value,
    },
}

/**
 * SQL for the cosine distance between a memo chunk and a query vector (one `?` placeholder):
 * vector(512) `embedding_v2` column via its HNSW vector_cosine_ops index.
 */
export const CHUNK_VECTOR_DISTANCE_SQL = `(skald_memochunk.embedding_v2 <=> ?::vector(${EMBEDDING_V2_DIMENSION}))`

/**
 * Extra WHERE predicate excluding chunks without an embedding (column is nullable).
 */
export const CHUNK_VECTOR_PRESENCE_SQL = 'AND skald_memochunk.embedding_v2 IS NOT NULL'

/**
 * Find memos by their summary and return each one's chunk closest to the query. A summary states what
 * a long discussion concluded, which no single chunk may say.
 */
export const memoSummaryVectorSearch = async (
    project: Project,
    embeddingVector: number[],
    topK: number,
    filters?: MemoFilter[]
): Promise<MemoChunkWithDistance[]> => {
    const { whereConditions, params } = buildFilterConditions(filters)
    const vector = JSON.stringify(embeddingVector)
    // "+ 0" keeps the per-memo lookup off the HNSW index, which would only see global neighbours.
    const sql = `
        WITH summary_hits AS (
            SELECT skald_memosummary.memo_id,
                skald_memosummary.embedding_v2 <=> ?::vector(${EMBEDDING_V2_DIMENSION}) AS distance
            FROM skald_memosummary
            JOIN skald_memo ON skald_memosummary.memo_id = skald_memo.uuid
            WHERE skald_memosummary.project_id = ?
            AND skald_memosummary.embedding_v2 IS NOT NULL
            ${whereConditions.map((condition) => `AND ${condition}`).join(' ')}
            ORDER BY distance
            LIMIT ?
        )
        SELECT nearest.uuid, nearest.chunk_content, nearest.chunk_index, nearest.memo_id, nearest.project_id,
            LEAST(summary_hits.distance, nearest.distance) AS distance
        FROM summary_hits
        CROSS JOIN LATERAL (
            SELECT skald_memochunk.uuid, skald_memochunk.chunk_content, skald_memochunk.chunk_index,
                skald_memochunk.memo_id, skald_memochunk.project_id, ${CHUNK_VECTOR_DISTANCE_SQL} AS distance
            FROM skald_memochunk
            WHERE skald_memochunk.memo_id = summary_hits.memo_id ${CHUNK_VECTOR_PRESENCE_SQL}
            ORDER BY ${CHUNK_VECTOR_DISTANCE_SQL} + 0
            LIMIT 1
        ) nearest
        ORDER BY distance
    `
    const rows = await DI.em
        .getConnection()
        .execute<any[]>(sql, [vector, project.uuid, ...params, topK, vector, vector])
    return rows.map((row) => ({
        chunk: {
            uuid: row.uuid,
            chunk_content: row.chunk_content,
            chunk_index: row.chunk_index,
            embedding: [],
            memo_uuid: row.memo_id,
            project_uuid: row.project_id,
        },
        distance: Number(row.distance),
    }))
}

/**
 * Search for the most similar memo chunks using cosine distance with optional filtering
 * Now includes enhanced ranking with metadata and temporal factors
 */
export const memoChunkVectorSearch = async (
    project: Project,
    embeddingVector: number[],
    topK: number = VECTOR_SEARCH_TOP_K,
    similarityThreshold: number = 0.95,
    filters?: MemoFilter[],
    useEnhancedRanking: boolean = true
): Promise<MemoChunkWithDistanceAndScore[]> => {
    const distanceSql = CHUNK_VECTOR_DISTANCE_SQL
    const cacheScope = {
        projectUuid: project.uuid,
        embeddingVersion: 'v2',
        topK,
        similarityThreshold,
        filters: filters ?? null,
        useEnhancedRanking,
    }

    const cached = await getCachedSearchResults(`vector:${JSON.stringify(embeddingVector)}`, cacheScope)
    if (cached) {
        return cached as MemoChunkWithDistanceAndScore[]
    }

    const { whereConditions, params } = buildFilterConditions(filters)
    const allParams = [
        JSON.stringify(embeddingVector),
        JSON.stringify(embeddingVector),
        similarityThreshold,
        project.uuid,
        ...params,
        topK + Math.min(topK, 20),
    ]

    let whereClause = `
        WHERE ${distanceSql} <= ?
        AND skald_memochunk.project_id = ?
        ${CHUNK_VECTOR_PRESENCE_SQL}
    `

    if (whereConditions.length > 0) {
        whereClause += ' AND ' + whereConditions.join(' AND ')
    }

    const sql = `
        SELECT
            skald_memochunk.uuid,
            skald_memochunk.chunk_content,
            skald_memochunk.chunk_index,
            skald_memochunk.embedding_v2,
            skald_memochunk.memo_id,
            skald_memochunk.project_id,
            ${distanceSql} as distance,
            skald_memo.created_at,
            skald_memo.updated_at,
            skald_memo.title,
            skald_memo.metadata
        FROM skald_memochunk
        JOIN skald_memo ON skald_memochunk.memo_id = skald_memo.uuid
        ${whereClause}
        ORDER BY distance
        LIMIT ?
    `

    try {
        const results = await DI.em.getConnection().execute<any[]>(sql, allParams)

        // Map results to MemoChunkWithDistance objects
        const basicResults =
            results?.map((row) => ({
                chunk: {
                    uuid: row.uuid,
                    chunk_content: row.chunk_content,
                    chunk_index: row.chunk_index,
                    embedding: row.embedding_v2,
                    memo_uuid: row.memo_id,
                    project_uuid: row.project_id,
                } as any,
                distance: row.distance,
                memo_info: {
                    created_at: new Date(row.created_at),
                    updated_at: new Date(row.updated_at),
                    title: row.title,
                    metadata: row.metadata,
                },
            })) || []

        // Apply enhanced ranking if enabled
        if (useEnhancedRanking) {
            const memosMap = new Map(
                basicResults.map((r) => [
                    r.chunk.memo_uuid,
                    {
                        uuid: r.chunk.memo_uuid,
                        title: r.memo_info.title,
                        created_at: r.memo_info.created_at,
                        updated_at: r.memo_info.updated_at,
                        metadata: r.memo_info.metadata,
                    },
                ])
            )

            const ranked = applyEnhancedRanking(
                basicResults.map((r) => r.chunk),
                basicResults.map((r) => r.distance),
                memosMap
            )

            // Sort by final_score and return topK
            const finalRanked = ranked
                .sort((a, b) => b.final_score - a.final_score)
                .slice(0, topK)
                .map((r) => ({
                    chunk: {
                        uuid: r.uuid,
                        chunk_content: r.chunk_content,
                        chunk_index: 0, // Will be set from chunk
                        embedding: [],
                        memo_uuid: r.memo_uuid,
                        project_uuid: '',
                    } as any,
                    distance: r.distance,
                    final_score: r.final_score,
                    ranking_factors: r.ranking_factors,
                }))

            await cacheSearchResults(`vector:${JSON.stringify(embeddingVector)}`, cacheScope, finalRanked)
            return finalRanked
        }

        // Fallback to basic results without enhanced ranking
        const finalBasic = basicResults
            .map((r) => ({
                chunk: r.chunk,
                distance: r.distance,
                final_score: Math.max(0, Math.min(1, 1 - r.distance / 2)),
            }))
            .slice(0, topK)

        await cacheSearchResults(`vector:${JSON.stringify(embeddingVector)}`, cacheScope, finalBasic)
        return finalBasic
    } catch (error) {
        throw new Error(`Vector search error: ${error}`)
    }
}

import { Project } from '@/entities/Project'
import { buildFilterConditions, MemoFilter } from '@/lib/filterUtils'
import { DI } from '@/di'
import { logger } from '@/lib/logger'
import { detectLanguage, Language } from '@/lib/languageDetector'
import { cacheSearchResults, getCachedSearchResults } from '@/lib/ragCache'
import { CHUNK_VECTOR_DISTANCE_SQL, CHUNK_VECTOR_PRESENCE_SQL } from '@/embeddings/vectorSearch'
import { DEFAULT_HNSW_CONFIG } from '@/lib/hnswOptimization'

// pgvector caps hnsw.ef_search at 1000; a larger set_config value fails the whole query.
const HNSW_MAX_EF_SEARCH = 1000

// RRF (Reciprocal Rank Fusion) constant - standard value from OneRAG
const RRF_K = 60

export interface HybridSearchResult {
    uuid: string
    chunk_content: string
    memo_uuid: string
    memo_title?: string
    doc_type?: string
    vector_score: number
    bm25_score: number
    hybrid_score: number
}

export interface HybridSearchConfig {
    vectorWeight?: number // Default: 0.7
    bm25Weight?: number // Default: 0.3
    topK?: number // Default: 10
    similarityThreshold?: number // Default: 1.2 (cosine distance 0~2 range, allows cosine_similarity >= 0.4)
    filters?: MemoFilter
}

export interface HybridSearchTuningProfile {
    isCJK: boolean
    isShortDefinitionQuery: boolean
    /** CJK query with no Latin/digit token: pg_trgm produces no usable trigrams for it. */
    isPureCjkQuery: boolean
    vectorWeight: number
    bm25Weight: number
    similarityThreshold: number
}

function getNormalizedQueryLength(queryText: string): number {
    return queryText.replace(/\s+/g, '')?.length ?? 0
}

function isShortCJKFeatureDefinitionQuery(queryText: string, isCJK: boolean): boolean {
    if (!isCJK) {
        return false
    }

    const normalized = queryText.trim()
    const compactLength = getNormalizedQueryLength(normalized)
    const definitionLike = /(기능|정의|개요|설명|소개|뭐야|이란|란\?|란$)/iu.test(normalized)

    return compactLength > 0 && compactLength <= 24 && definitionLike
}

function isComparisonOrDefinitionQuery(queryText: string): boolean {
    return /(차이|비교|다른 점|기능 설명|정의|개요|설명|뭐야|무엇)/iu.test(queryText)
}

function applyDocumentTypeBias(queryText: string, result: HybridSearchResult): HybridSearchResult {
    if (!isComparisonOrDefinitionQuery(queryText)) {
        return result
    }

    const docType = result.doc_type?.toLowerCase()
    let multiplier = 1
    if (docType === 'information') {
        multiplier = 1.18
    } else if (docType === 'release') {
        multiplier = 1
    }

    return {
        ...result,
        hybrid_score: result.hybrid_score * multiplier,
    }
}

export function resolveHybridSearchTuningProfile(
    queryText: string,
    config: HybridSearchConfig = {}
): HybridSearchTuningProfile {
    const similarityThreshold = config.similarityThreshold ?? 1.2
    const detectedLang = detectLanguage(queryText)
    const isCJK =
        detectedLang === Language.KOREAN || detectedLang === Language.JAPANESE || detectedLang === Language.CHINESE
    const isShortDefinitionQuery = isShortCJKFeatureDefinitionQuery(queryText, isCJK)
    const isComparisonOrDefinition = isComparisonOrDefinitionQuery(queryText)

    // pg_trgm cannot produce trigrams for Korean-only text, so the lexical arm returns arbitrary
    // rows for pure-CJK queries. Measured against the golden set (backend/eval/offline-2026-11-01.json),
    // zeroing that arm beat both the trgm arm and a to_tsvector('simple') replacement.
    const hasLatinOrDigitToken = /[A-Za-z0-9]/.test(queryText)
    const isPureCjkQuery = isCJK && !hasLatinOrDigitToken
    const cjkLexicalWeight = isShortDefinitionQuery ? 0.65 : 0.5
    const defaultBm25Weight = isCJK ? (isPureCjkQuery ? 0 : cjkLexicalWeight) : 0.3
    const defaultVectorWeight = isCJK ? 1 - defaultBm25Weight : 0.7

    return {
        isCJK,
        isShortDefinitionQuery,
        isPureCjkQuery,
        vectorWeight: config.vectorWeight ?? defaultVectorWeight,
        bm25Weight: config.bm25Weight ?? defaultBm25Weight,
        similarityThreshold: isShortDefinitionQuery
            ? Math.max(0.35, similarityThreshold - 0.1)
            : isComparisonOrDefinition
              ? Math.max(0.35, similarityThreshold - 0.05)
              : similarityThreshold,
    }
}

export class HybridSearchService {
    /**
     * Perform hybrid search combining vector similarity and BM25 keyword search
     * Uses score normalization and weighted fusion for optimal results
     */
    static async hybridSearch(
        project: Project,
        queryEmbedding: number[],
        queryText: string,
        config: HybridSearchConfig = {}
    ): Promise<HybridSearchResult[]> {
        const { topK = 10, filters } = config
        const tuningProfile = resolveHybridSearchTuningProfile(queryText, config)
        const detectedLang = detectLanguage(queryText)
        const {
            isCJK,
            isShortDefinitionQuery,
            vectorWeight,
            bm25Weight,
            similarityThreshold: adjustedSimilarityThreshold,
        } = tuningProfile

        const cacheScope = {
            projectUuid: project.uuid,
            embeddingVersion: 'v2',
            topK,
            similarityThreshold: adjustedSimilarityThreshold,
            vectorWeight,
            bm25Weight,
            detectedLang,
            isShortDefinitionQuery,
            filters: filters ?? null,
        }

        const cached = await getCachedSearchResults(queryText, cacheScope)
        if (cached) {
            return cached as HybridSearchResult[]
        }

        logger.debug(
            {
                detectedLang,
                isCJK,
                isShortDefinitionQuery,
                vectorWeight,
                bm25Weight,
                similarityThreshold: adjustedSimilarityThreshold,
                query: queryText.slice(0, 50),
            },
            'Hybrid search: dynamic RRF weights applied'
        )
        const searchBudget = topK + Math.min(topK, 20)
        const [vectorResults, bm25Results] = await Promise.all([
            this.vectorSearch(
                project,
                queryEmbedding,
                searchBudget,
                adjustedSimilarityThreshold,
                filters ? [filters] : undefined
            ),
            bm25Weight > 0
                ? this.bm25Search(project, queryText, searchBudget, filters ? [filters] : undefined)
                : Promise.resolve([]),
        ])
        // A sub-search returns null when its query failed. The live request still degrades gracefully
        // to the surviving branch, but a degraded result must never be cached (it would be served
        // unchanged for the whole TTL after a transient database error).
        const isDegraded = vectorResults === null || bm25Results === null
        const combined = this.combineScoresRRF(vectorResults ?? [], bm25Results ?? [], vectorWeight, bm25Weight)
        const finalResults = combined
            .map((result) => applyDocumentTypeBias(queryText, result))
            .sort((a, b) => b.hybrid_score - a.hybrid_score)
            .slice(0, topK)

        if (isDegraded) {
            logger.warn({ query: queryText.slice(0, 50) }, 'Hybrid search: skipped caching degraded result')
        } else {
            await cacheSearchResults(queryText, cacheScope, finalResults)
        }

        return finalResults
    }

    /**
     * Vector search using pgvector cosine distance
     */
    private static async vectorSearch(
        project: Project,
        embeddingVector: number[],
        topK: number,
        similarityThreshold: number,
        filters?: MemoFilter[]
    ): Promise<Array<{
        uuid: string
        chunk_content: string
        memo_uuid: string
        memo_title?: string
        doc_type?: string
        vector_score: number
    }> | null> {
        const { whereConditions, params } = buildFilterConditions(filters || [])
        const allParams = [
            JSON.stringify(embeddingVector),
            JSON.stringify(embeddingVector),
            similarityThreshold,
            project.uuid,
            ...params,
            topK,
        ]

        const distanceSql = CHUNK_VECTOR_DISTANCE_SQL
        let whereClause = `
            WHERE ${distanceSql} <= ?
            AND skald_memochunk.project_id = ?
            ${CHUNK_VECTOR_PRESENCE_SQL}
        `

        if (whereConditions.length > 0) {
            whereClause += ' AND ' + whereConditions.join(' AND ')
        }

        // pgvector only uses the HNSW index for an ascending `ORDER BY <distance> LIMIT n`, so the
        // nearest rows are selected by distance first and the cosine score is derived outside.
        const sql = `
            SELECT
                nearest.uuid,
                nearest.chunk_content,
                nearest.memo_uuid,
                nearest.memo_title,
                nearest.doc_type,
                (1 - nearest.distance) as vector_score
            FROM (
                SELECT
                    skald_memochunk.uuid,
                    skald_memochunk.chunk_content,
                    skald_memochunk.memo_uuid,
                    skald_memo.title AS memo_title,
                    skald_memo.metadata->>'doc_type' AS doc_type,
                    ${distanceSql} AS distance
                FROM skald_memochunk
                JOIN skald_memo ON skald_memochunk.memo_id = skald_memo.uuid
                ${whereClause}
                ORDER BY distance
                LIMIT ?
            ) AS nearest
            ORDER BY nearest.distance
        `

        try {
            const efSearch = Math.min(
                HNSW_MAX_EF_SEARCH,
                Math.max(DEFAULT_HNSW_CONFIG.efSearch, topK * 2)
            )
            const connection = DI.em.getConnection()
            const results = await connection.transactional(async (trx) => {
                const extension = await connection.execute<{ extversion: string }[]>(
                    `SELECT extversion FROM pg_extension WHERE extname = 'vector'`,
                    [],
                    'all',
                    trx
                )
                const [majorVersion = 0, minorVersion = 0] = (extension[0]?.extversion ?? '0.0')
                    .split('.')
                    .map(Number)
                const supportsIterativeScan = majorVersion > 0 || minorVersion >= 8

                if (supportsIterativeScan) {
                    // Transaction-local tuning on the same connection as the query, so an HNSW scan
                    // keeps looking until the filter and LIMIT are satisfied (strict order).
                    await connection.execute(
                        "SELECT set_config('hnsw.iterative_scan', 'strict_order', true), set_config('hnsw.ef_search', ?, true)",
                        [String(efSearch)],
                        'all',
                        trx
                    )
                    const indexed = await connection.execute<any[]>(sql, allParams, 'all', trx)
                    if ((indexed?.length ?? 0) >= topK) {
                        return indexed
                    }
                    logger.warn(
                        { requested: topK, returned: indexed?.length ?? 0 },
                        'Hybrid vector search returned fewer rows than requested; retrying with an exact scan'
                    )
                }

                // Exact scan fallback: pgvector older than 0.8 has no iterative scan, and an HNSW
                // scan that hits its tuple cap can return too few rows after the project filter.
                await connection.execute("SELECT set_config('enable_indexscan', 'off', true)", [], 'all', trx)
                return connection.execute<any[]>(sql, allParams, 'all', trx)
            })

            return (results || []).map((row) => ({
                uuid: row.uuid,
                chunk_content: row.chunk_content,
                memo_uuid: row.memo_uuid,
                memo_title: row.memo_title,
                doc_type: row.doc_type,
                vector_score: Math.max(0, Math.min(1, row.vector_score)),
            }))
        } catch (error) {
            logger.error({ err: error }, 'Vector search error in hybrid search')
            return null
        }
    }

    /**
     * BM25 search using PostgreSQL full-text search or pg_trgm for CJK languages
     */
    private static async bm25Search(
        project: Project,
        queryText: string,
        topK: number,
        filters?: MemoFilter[]
    ): Promise<Array<{
        uuid: string
        chunk_content: string
        memo_uuid: string
        memo_title?: string
        doc_type?: string
        bm25_score: number
    }> | null> {
        const detectedLanguage = detectLanguage(queryText)
        const isCJK =
            detectedLanguage === Language.KOREAN ||
            detectedLanguage === Language.JAPANESE ||
            detectedLanguage === Language.CHINESE

        if (isCJK) {
            return this.trgmSearch(project, queryText, topK, filters)
        }

        return this.fullTextSearch(project, queryText, topK, filters)
    }

    /**
     * Full-text search for English and other languages using PostgreSQL tsvector
     */
    private static async fullTextSearch(
        project: Project,
        queryText: string,
        topK: number,
        filters?: MemoFilter[]
    ): Promise<Array<{
        uuid: string
        chunk_content: string
        memo_uuid: string
        memo_title?: string
        bm25_score: number
    }> | null> {
        const { whereConditions, params } = buildFilterConditions(filters || [])
        const allParams = [
            queryText,
            queryText,
            queryText,
            project.uuid,
            queryText,
            queryText,
            queryText,
            ...params,
            topK,
        ]

        let whereClause = `
            WHERE skald_memochunk.project_id = ?
            AND (
                skald_memochunk.content_tsvector @@ plainto_tsquery('english', ?)
                OR to_tsvector('english', COALESCE(skald_memo.title, '')) @@ plainto_tsquery('english', ?)
                OR to_tsvector('english', COALESCE(skald_memo.metadata->>'search_text', '')) @@ plainto_tsquery('english', ?)
            )
        `

        if (whereConditions.length > 0) {
            whereClause += ' AND ' + whereConditions.join(' AND ')
        }

        const sql = `
            SELECT
                skald_memochunk.uuid,
                skald_memochunk.chunk_content,
                skald_memochunk.memo_uuid,
                skald_memo.title AS memo_title,
                skald_memo.metadata->>'doc_type' AS doc_type,
                GREATEST(
                    ts_rank(skald_memochunk.content_tsvector, plainto_tsquery('english', ?)),
                    ts_rank(to_tsvector('english', COALESCE(skald_memo.title, '')), plainto_tsquery('english', ?)),
                    ts_rank(
                        to_tsvector('english', COALESCE(skald_memo.metadata->>'search_text', '')),
                        plainto_tsquery('english', ?)
                    ) * 1.1
                ) as bm25_score
            FROM skald_memochunk
            JOIN skald_memo ON skald_memochunk.memo_id = skald_memo.uuid
            ${whereClause}
            ORDER BY bm25_score DESC
            LIMIT ?
        `

        try {
            const results = await DI.em.getConnection().execute<any[]>(sql, allParams)

            return (results || []).map((row) => ({
                uuid: row.uuid,
                chunk_content: row.chunk_content,
                memo_uuid: row.memo_uuid,
                memo_title: row.memo_title,
                doc_type: row.doc_type,
                bm25_score: Number(row.bm25_score) || 0,
            }))
        } catch (error) {
            logger.error({ err: error }, 'BM25 search error in hybrid search')
            return null
        }
    }

    private static async trgmSearch(
        project: Project,
        queryText: string,
        topK: number,
        filters?: MemoFilter[]
    ): Promise<Array<{
        uuid: string
        chunk_content: string
        memo_uuid: string
        memo_title?: string
        doc_type?: string
        bm25_score: number
    }> | null> {
        const { whereConditions, params } = buildFilterConditions(filters || [])
        const sanitizedQuery = queryText.trim()
        const allParams = [sanitizedQuery, sanitizedQuery, sanitizedQuery, project.uuid, ...params, topK]

        let whereClause = `
            WHERE skald_memochunk.project_id = ?
            AND (
                similarity(skald_memochunk.chunk_content, ?) > 0
                OR similarity(COALESCE(skald_memo.title, ''), ?) > 0
                OR similarity(COALESCE(skald_memo.metadata->>'search_text', ''), ?) > 0
            )
        `

        if (whereConditions.length > 0) {
            whereClause += ' AND ' + whereConditions.join(' AND ')
        }

        const sql = `
            SELECT
                skald_memochunk.uuid,
                skald_memochunk.chunk_content,
                skald_memochunk.memo_uuid,
                skald_memo.title AS memo_title,
                skald_memo.metadata->>'doc_type' AS doc_type,
                GREATEST(
                    similarity(skald_memochunk.chunk_content, ?),
                    similarity(COALESCE(skald_memo.title, ''), ?),
                    similarity(COALESCE(skald_memo.metadata->>'search_text', ''), ?) * 1.1
                ) as bm25_score
            FROM skald_memochunk
            JOIN skald_memo ON skald_memochunk.memo_id = skald_memo.uuid
            ${whereClause}
            ORDER BY bm25_score DESC
            LIMIT ?
        `

        try {
            const results = await DI.em.getConnection().execute<any[]>(sql, allParams)

            return (results || []).map((row) => ({
                uuid: row.uuid,
                chunk_content: row.chunk_content,
                memo_uuid: row.memo_uuid,
                memo_title: row.memo_title,
                doc_type: row.doc_type,
                bm25_score: Number(row.bm25_score) || 0,
            }))
        } catch (error) {
            logger.error({ err: error }, 'Trigram search error in hybrid search')
            return null
        }
    }

    /**
     * Combine vector and BM25 results using Reciprocal Rank Fusion (RRF)
     * More robust than score normalization as it uses ranking positions rather than raw scores
     */
    private static combineScoresRRF(
        vectorResults: Array<{
            uuid: string
            chunk_content: string
            memo_uuid: string
            memo_title?: string
            doc_type?: string
            vector_score: number
        }>,
        bm25Results: Array<{
            uuid: string
            chunk_content: string
            memo_uuid: string
            memo_title?: string
            doc_type?: string
            bm25_score: number
        }>,
        vectorWeight: number = 1.0,
        bm25Weight: number = 1.0
    ): HybridSearchResult[] {
        const resultMap = new Map<string, HybridSearchResult>()

        vectorResults.forEach((result, index) => {
            const rrfScore = vectorWeight / (RRF_K + index + 1)
            resultMap.set(result.uuid, {
                uuid: result.uuid,
                chunk_content: result.chunk_content,
                memo_uuid: result.memo_uuid,
                memo_title: result.memo_title,
                doc_type: result.doc_type,
                vector_score: result.vector_score,
                bm25_score: 0,
                hybrid_score: rrfScore,
            })
        })

        bm25Results.forEach((result, index) => {
            const rrfScore = bm25Weight / (RRF_K + index + 1)
            const existing = resultMap.get(result.uuid)
            if (existing) {
                existing.bm25_score = result.bm25_score
                existing.hybrid_score += rrfScore
            } else {
                resultMap.set(result.uuid, {
                    uuid: result.uuid,
                    chunk_content: result.chunk_content,
                    memo_uuid: result.memo_uuid,
                    memo_title: result.memo_title,
                    doc_type: result.doc_type,
                    vector_score: 0,
                    bm25_score: result.bm25_score,
                    hybrid_score: rrfScore,
                })
            }
        })

        return Array.from(resultMap.values())
    }
}

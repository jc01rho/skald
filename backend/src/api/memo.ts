import express, { Request, Response } from 'express'
import { z } from 'zod'
import multer from 'multer'
import { FilterQuery, QueryOrder, QueryOrderMap, RequestContext, raw } from '@mikro-orm/postgresql'
import { DI } from '@/di'
import { NextFunction } from 'express'
import {
    createNewMemo,
    createNewDocumentMemo,
    sendMemoForAsyncProcessing,
    shouldEnqueueMemoProcessing,
} from '@/lib/createMemoUtils'
import { requireProjectAccess } from '@/middleware/authMiddleware'
import { Project } from '@/entities/Project'
import { MemoContent } from '@/entities/MemoContent'
import { MemoSummary } from '@/entities/MemoSummary'
import { MemoTag } from '@/entities/MemoTag'
import { MemoChunk } from '@/entities/MemoChunk'
import { MemoParentChunk } from '@/entities/MemoParentChunk'
import { Memo } from '@/entities/Memo'
import { logger } from '@/lib/logger'
import { deleteFileFromS3 } from '@/lib/s3Utils'
import { sha256, sha256Buffer } from '@/lib/hashUtils'
import {
    DATALAB_API_KEY,
    IS_CLOUD,
    TEST,
    DOCUMENT_EXTRACTION_PROVIDER,
    DOCLING_SERVICE_URL,
    S3_BUCKET_NAME,
} from '@/settings'
import * as Sentry from '@sentry/node'
import { Organization } from '@/entities/Organization'
import { UsageTrackingService } from '@/services/usageTrackingService'
import { calculateMemoWritesUsage } from '@/lib/usageTrackingUtils'
import { CachedQueries } from '@/queries/cachedQueries'
import { SpecAnnotation } from '@/entities/SpecAnnotation'
import { buildMemoAnnotations } from '@/lib/specAnnotationProjection'

const ALLOWED_EXTENSIONS = ['.pdf', '.doc', '.docx', '.pptx', '.xls', '.xlsx']

// configure multer for file uploads (store in memory)
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 100 * 1024 * 1024, // 100MB limit
    },
    fileFilter: (req, file, cb) => {
        const originalname = file.originalname.toLowerCase()
        const hasValidExtension = ALLOWED_EXTENSIONS.some((ext) => originalname.endsWith(ext))

        if (hasValidExtension) {
            cb(null, true)
        } else {
            cb(new Error(`Invalid file type. Allowed types: ${ALLOWED_EXTENSIONS.join(', ')}`) as any, false)
        }
    },
})

const CreatePlaintextMemoRequest = z.object({
    title: z.string().min(1, 'Title is required').max(255, 'Title must be 255 characters or less'),
    content: z.string().min(1, 'Content is required'),
    source: z.string().max(255).optional().nullable(),
    reference_id: z.string().max(255).optional().nullable(),
    expiration_date: z.coerce
        .date()
        .optional()
        .nullable()
        .refine((date) => (date ? date > new Date() : true), {
            message: 'Expiration date must be in the future',
            path: ['expiration_date'],
        }),
    tags: z.array(z.string()).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
})

const UpdateMemoRequest = z.object({
    title: z.string().max(255).optional().nullable(),
    metadata: z.record(z.string(), z.unknown()).optional().nullable(),
    client_reference_id: z.string().max(255).optional().nullable(),
    source: z.string().max(255).optional().nullable(),
    expiration_date: z.coerce.date().optional().nullable(),
    content: z.string().optional().nullable(),
    tags: z.array(z.string()).optional().nullable(),
})

const MemoExactRevisionQuery = z.object({
    required_revision_id: z.string().uuid().optional(),
})

const canonicalMemoError = (res: Response, code: 'MEMO_REVISION_MISMATCH' | 'SPEC_PROCESSING', message: string) =>
    res.status(409).json({ error: { code, message } })

const canonicalMutationError = (res: Response) =>
    res.status(409).json({
        error: {
            code: 'CANONICAL_MEMO_MUTATION_FORBIDDEN',
            message: 'Canonical spec memos must be changed through stage-and-publish',
        },
    })

interface CanonicalMemoProjection {
    source_id: string
    active_revision_id: string | null
    memo_projection_revision_id: string
    memo_projection_canonical_hash: string
    revision_content_hash: string | null
}

const canonicalMemoProjection = async (projectId: string, memoId: string): Promise<CanonicalMemoProjection | null> => {
    const rows = await DI.em.getConnection().execute<CanonicalMemoProjection[]>(
        `select s.uuid as source_id,
                s.active_revision_id,
                s.memo_projection_revision_id,
                s.memo_projection_canonical_hash,
                r.content_hash as revision_content_hash
           from skald_spec_source s
           left join skald_spec_revision r
             on r.project_id = s.project_id
            and r.source_id = s.uuid
            and r.uuid = s.active_revision_id
          where s.project_id = ? and s.memo_id = ?
          limit 1`,
        [projectId, memoId]
    )
    return rows[0] || null
}

const isCanonicalMemo = async (projectId: string, memoId: string): Promise<boolean> =>
    (await canonicalMemoProjection(projectId, memoId)) !== null
const validateMemoOperationRequestMiddleware = () => {
    return async (req: Request, res: Response, next: NextFunction) => {
        const project = req.context?.requestUser?.project
        if (!project) {
            return res.status(404).json({ error: 'Project not found' })
        }

        const idType = (req.query.id_type as string) || 'memo_uuid'

        if (idType !== 'memo_uuid' && idType !== 'reference_id') {
            return res.status(400).json({
                error: "id_type must be either 'memo_uuid' or 'reference_id'",
            })
        }

        return next()
    }
}

const createFileMemo = async (req: Request, res: Response) => {
    const project = req.context?.requestUser?.project
    if (!project) {
        return res.status(404).json({ error: 'Project not found' })
    }

    const file = req.file
    if (!file) {
        return res.status(400).json({ error: 'No file provided' })
    }

    try {
        const title = req.body.title || file.originalname
        const source = req.body.source || null
        const reference_id = req.body.reference_id || null
        const expiration_date = req.body.expiration_date ? new Date(req.body.expiration_date) : null
        const tags = req.body.tags ? JSON.parse(req.body.tags) : []
        const metadata = req.body.metadata ? JSON.parse(req.body.metadata) : {}

        const memoData = {
            title: title.substring(0, 255),
            source,
            reference_id,
            expiration_date,
            tags,
            metadata: {
                ...metadata,
                original_filename: file.originalname,
                mimetype: file.mimetype,
                size: file.size,
                file_hash: sha256Buffer(file.buffer),
            },
            type: 'document',
        }

        const memo = await createNewDocumentMemo(memoData, project, file)
        return res.status(201).json({ memo_uuid: memo.uuid })
    } catch (error) {
        logger.error({ err: error }, 'Error processing file upload')
        return res.status(500).json({ error: 'Failed to process uploaded file' })
    }
}

const handleMulterError = (err: any, req: Request, res: Response, next: NextFunction) => {
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({ error: 'File size exceeds 100MB limit' })
        }
        return res.status(400).json({ error: `File upload error: ${err.message}` })
    }
    if (err) {
        if (err.message && err.message.includes('Invalid file type')) {
            return res.status(400).json({ error: err.message })
        }
        Sentry.captureException(err)
        return res.status(503).json({ error: 'Service unavailable' })
    }
    next()
}

const createPlaintextMemo = async (req: Request, res: Response) => {
    const project = req.context?.requestUser?.project
    if (!project) {
        return res.status(404).json({ error: 'Project not found' })
    }

    const contentType = req.headers['content-type']
    if (!contentType) {
        return res.status(400).json({ error: 'Content-Type header is required' })
    }

    const isMultipart = contentType.startsWith('multipart/form-data')
    const isJson = contentType.startsWith('application/json')

    if (!isMultipart && !isJson) {
        return res.status(400).json({
            error: 'Content-Type must be multipart/form-data or application/json',
        })
    }

    // multipart requests are handled by middleware, this should not be reached
    // but kept as fallback
    if (isMultipart) {
        return res.status(400).json({ error: 'Multipart request not processed by middleware' })
    }

    // Handle JSON request
    const validatedData = CreatePlaintextMemoRequest.safeParse(req.body)
    if (!validatedData.success) {
        const errorMessages = validatedData.error.errors.map((err) => err.message)
        return res.status(400).json({ error: errorMessages.join(',') })
    }

    const memo = await createNewMemo({ ...validatedData.data, type: 'plaintext' }, project)

    const writeOperationsUsed = calculateMemoWritesUsage(validatedData.data.content)

    await new UsageTrackingService(DI.em).incrementMemoOperations(
        { uuid: project.organization.uuid } as Organization,
        writeOperationsUsed
    )

    return res.status(201).json({ memo_uuid: memo.uuid })
}

/** The spec's state in its source system: quarantined means it is missing from the latest snapshot. */
async function latestSpecLifecycle(
    projectUuid: string,
    memoUuid: string
): Promise<{ disposition: string; observed_at: Date } | undefined> {
    const [event] = await DI.em.getConnection().execute<{ disposition: string; observed_at: Date }[]>(
        `SELECT disposition, observed_at FROM skald_spec_lifecycle_event
         WHERE project_id = ? AND memo_id = ?
         ORDER BY observed_at DESC, created_at DESC LIMIT 1`,
        [projectUuid, memoUuid]
    )
    return event
}

export const getMemo = async (req: Request, res: Response) => {
    const project = req.context?.requestUser?.project as Project
    const { id } = req.params
    const idType = (req.query.id_type as string) || 'memo_uuid'

    const whereClause = idType === 'memo_uuid' ? { uuid: id, project } : { client_reference_id: id, project }

    const memo = await DI.memos.findOne(whereClause, {
        populate: ['project'],
        orderBy: { updated_at: 'desc', created_at: 'desc' },
    })

    if (!memo) {
        return res.status(404).json({ error: 'Memo not found' })
    }

    const revisionQuery = MemoExactRevisionQuery.safeParse(req.query)
    if (!revisionQuery.success) {
        return res.status(400).json({
            error: { code: 'INVALID_REQUEST', message: 'required_revision_id must be a UUID' },
        })
    }

    // Load related data for detailed response
    const [memoContent, memoSummary, memoTags, memoChunks] = await Promise.all([
        DI.memoContents.findOne({ memo }),
        DI.memoSummaries.findOne({ memo }),
        DI.memoTags.find({ memo }),
        DI.memoChunks.find(
            { memo },
            { orderBy: { chunk_index: 'asc' }, fields: ['uuid', 'chunk_content', 'chunk_index'] }
        ),
    ])

    const specProjection = await canonicalMemoProjection(project.uuid, memo.uuid)
    if (specProjection) {
        if (!specProjection.active_revision_id || !specProjection.revision_content_hash || !memoContent) {
            return canonicalMemoError(res, 'SPEC_PROCESSING', 'Canonical memo projection is not published')
        }

        const requiredRevisionId = revisionQuery.data.required_revision_id
        const currentContentHash = sha256(memoContent.content)
        if (
            (requiredRevisionId !== undefined && specProjection.active_revision_id !== requiredRevisionId) ||
            specProjection.memo_projection_revision_id !== specProjection.active_revision_id ||
            specProjection.revision_content_hash !== currentContentHash ||
            specProjection.memo_projection_canonical_hash !== currentContentHash ||
            memo.content_hash !== currentContentHash
        ) {
            return canonicalMemoError(res, 'MEMO_REVISION_MISMATCH', 'Canonical memo revision does not match published content')
        }
    }

    const processingStatus = memo.processing_status === 'received' ? 'processing' : memo.processing_status

    const lifecycle = await latestSpecLifecycle(project.uuid, memo.uuid)

    const detailedMemo = {
        uuid: memo.uuid,
        created_at: memo.created_at,
        updated_at: memo.updated_at,
        title: memo.title,
        content: memoContent?.content || null,
        summary: memoSummary?.summary || null,
        metadata: memo.metadata,
        client_reference_id: memo.client_reference_id,
        contentHash: memo.content_hash,
        source: memo.source,
        type: memo.type,
        expiration_date: memo.expiration_date,
        archived: memo.archived,
        processing_status: processingStatus,
        tags: memoTags.map((tag) => ({ uuid: tag.uuid, tag: tag.tag })),
        chunks: memoChunks.map((chunk) => ({
            uuid: chunk.uuid,
            chunk_content: chunk.chunk_content,
            chunk_index: chunk.chunk_index,
        })),
        ...(lifecycle ? { spec_lifecycle: lifecycle } : {}),
        ...(specProjection
            ? {
                  spec_annotations: buildMemoAnnotations(
                      await DI.em.find(SpecAnnotation, {
                          project,
                          source_id: specProjection.source_id,
                          status: { $ne: 'ARCHIVED' },
                      })
                  ),
              }
            : {}),
    }

    return res.status(200).json(detailedMemo)
}
export const updateMemo = async (req: Request, res: Response) => {
    const project = req.context?.requestUser?.project as Project
    const { id } = req.params
    const idType = (req.query.id_type as string) || 'memo_uuid'

    const whereClause = idType === 'memo_uuid' ? { uuid: id, project } : { client_reference_id: id, project }

    const memo = await DI.memos.findOne(whereClause, {
        populate: ['project'],
        orderBy: { updated_at: 'desc', created_at: 'desc' },
    })

    if (!memo) {
        return res.status(404).json({ error: 'Memo not found' })
    }

    if (await isCanonicalMemo(project.uuid, memo.uuid)) {
        return canonicalMutationError(res)
    }

    const validatedData = UpdateMemoRequest.safeParse(req.body)
    if (!validatedData.success) {
        const errorMessages = validatedData.error.errors.map((err) => {
            const path = err.path.join('.')
            return path ? `${path}: ${err.message}` : err.message
        })
        return res.status(400).json({ error: errorMessages.join('; ') })
    }

    const em = DI.em.fork()

    let needsProcessing = false

    try {
        await em.begin()

        let memoUpdated = false
        for (const field of Object.keys(validatedData.data) as (keyof typeof validatedData.data)[]) {
            if (field === 'content') {
                const newContent = validatedData.data['content'] as string
                const nextContentHash = sha256(newContent)

                if (!shouldEnqueueMemoProcessing(memo.content_hash, nextContentHash)) {
                    continue
                }

                needsProcessing = true
                memoUpdated = true

                const memoContent = await DI.memoContents.findOne({ memo })
                if (memoContent) {
                    memoContent.content = newContent
                    em.persist(memoContent)
                } else {
                    em.persist(
                        em.create(MemoContent, {
                            uuid: crypto.randomUUID(),
                            memo,
                            content: newContent,
                            project,
                        })
                    )
                }

                memo.content_length = newContent.length
                memo.content_hash = nextContentHash
                // Marks the memo as waiting for processing, so the stuck-memo sweeper re-publishes it
                // if the post-commit queue publish below fails.
                memo.processing_status = 'received'

                await em.nativeDelete(MemoSummary, { memo })
                await em.nativeDelete(MemoChunk, { memo })
                await em.nativeDelete(MemoParentChunk, { memo })
            } else if (field !== 'tags') {
                if (validatedData.data[field] === null || validatedData.data[field] === undefined) {
                    continue
                }

                // Chunk embeddings include the title. Documents are left out: reprocessing re-parses the file.
                if (field === 'title' && memo.type !== 'document' && memo.title !== validatedData.data.title) {
                    needsProcessing = true
                    memo.processing_status = 'received'
                }

                memo[field] = validatedData.data[field]
                memoUpdated = true
            }
        }

        // Tags are rows of their own: replaced when sent, kept otherwise, because processing does not rebuild them.
        const { tags } = validatedData.data
        if (tags !== undefined && tags !== null) {
            await em.nativeDelete(MemoTag, { memo })
            em.persist(tags.map((tag) => em.create(MemoTag, { uuid: crypto.randomUUID(), memo, tag, project })))
            memoUpdated = true
        }

        if (memoUpdated) {
            memo.updated_at = new Date()
        }

        await em.persistAndFlush(memo)
        await em.commit()
    } catch (error) {
        logger.error({ err: error }, 'Error in memo endpoint')
        await em.rollback()
        return res.status(503).json({ error: 'Service unavailable' })
    }

    // publish only after a successful commit so the worker never reads pre-commit
    // content (and no job is published for a transaction that was rolled back)
    if (needsProcessing) {
        try {
            await sendMemoForAsyncProcessing(memo)
        } catch (error) {
            // The update is committed and the memo is in 'received', so the stuck-memo sweeper
            // re-publishes it; a client retry would not, because the content hash is now unchanged.
            logger.error(
                { err: error, memoUuid: memo.uuid },
                'Failed to enqueue memo for processing; the stuck-memo sweeper will retry'
            )
        }
    }

    return res.status(200).json({ ok: true })
}

export const listMemos = async (req: Request, res: Response) => {
    const project = req.context?.requestUser?.project as Project

    if (!project) {
        return res.status(404).json({ error: 'Project not found' })
    }

    const page = parseInt(req.query.page as string) || 1
    const pageSize = parseInt(req.query.page_size as string) || 20
    const maxPageSize = 100
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : ''
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : ''
    const maxQueryLength = 200

    if (pageSize > maxPageSize) {
        return res.status(400).json({ error: `page_size must be less than or equal to ${maxPageSize}` })
    }

    if (page < 1) {
        return res.status(400).json({ error: 'page must be greater than or equal to 1' })
    }

    if (query.length > maxQueryLength) {
        return res.status(400).json({ error: `q must be at most ${maxQueryLength} characters` })
    }

    const offset = (page - 1) * pageSize
    const whereClause: FilterQuery<Memo> = source ? { project, source } : { project }
    if (query) {
        const pattern = `%${query.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
        whereClause.$or = [{ title: { $ilike: pattern } }, { client_reference_id: { $ilike: pattern } }]
    }

    const searchRank = raw(
        (alias: string) =>
            `CASE
                WHEN lower(${alias}.title) = lower(?)
                  OR lower(${alias}.client_reference_id) = lower(?)
                  OR right(lower(${alias}.client_reference_id), length(?) + 1) = ':' || lower(?) THEN 0
                WHEN left(lower(${alias}.title), length(?)) = lower(?)
                  OR left(lower(${alias}.client_reference_id), length(?)) = lower(?) THEN 1
                ELSE 2
            END`,
        Array(8).fill(query)
    )
    const orderBy: QueryOrderMap<Memo>[] = query
        ? [{ [searchRank]: QueryOrder.ASC }, { created_at: QueryOrder.DESC }]
        : [{ created_at: QueryOrder.DESC }]

    const [memos, totalCount] = await DI.memos.findAndCount(whereClause, {
        orderBy,
        limit: pageSize,
        offset: offset,
    })

    // Load summaries for all memos
    const memoSummaries = await DI.memoSummaries.find({
        memo: { $in: memos.map((m) => m.uuid) },
    })

    const summaryMap = new Map(memoSummaries.map((s) => [s.memo.uuid, s.summary]))

    const results = memos.map((memo) => {
        const processingStatus = memo.processing_status === 'received' ? 'processing' : memo.processing_status
        return {
            uuid: memo.uuid,
            created_at: memo.created_at,
            updated_at: memo.updated_at,
            title: memo.title,
            summary: summaryMap.get(memo.uuid) || null,
            content_length: memo.content_length,
            metadata: memo.metadata,
            client_reference_id: memo.client_reference_id,
            processing_status: processingStatus,
        }
    })

    return res.status(200).json({
        results,
        count: totalCount,
        page,
        page_size: pageSize,
        total_pages: Math.ceil(totalCount / pageSize),
    })
}

export const deleteMemo = async (req: Request, res: Response) => {
    const project = req.context?.requestUser?.project as Project
    const { id } = req.params
    const idType = (req.query.id_type as string) || 'memo_uuid'

    const whereClause = idType === 'memo_uuid' ? { uuid: id, project } : { client_reference_id: id, project }

    const memo = await DI.memos.findOne(whereClause, {
        populate: ['project'],
        orderBy: { updated_at: 'desc', created_at: 'desc' },
    })

    if (!memo) {
        return res.status(404).json({ error: 'Memo not found' })
    }

    if (await isCanonicalMemo(project.uuid, memo.uuid)) {
        return canonicalMutationError(res)
    }

    // Delete file from S3 if it exists
    if (memo.metadata && memo.metadata.s3_key) {
        try {
            await deleteFileFromS3(memo.metadata.s3_key as string)
        } catch (error) {
            logger.error({ err: error, memoUuid: memo.uuid }, 'Failed to delete file from S3')
            // Continue with memo deletion even if S3 deletion fails
        }
    }

    // delete memo and all related data -- content, summary, tags, chunks
    await DI.em.transactional(async (em) => {
        await em.nativeDelete(MemoContent, { memo: { $in: [memo.uuid] } })
        await em.nativeDelete(MemoSummary, { memo: { $in: [memo.uuid] } })
        await em.nativeDelete(MemoTag, { memo: { $in: [memo.uuid] } })
        await em.nativeDelete(MemoChunk, { memo: { $in: [memo.uuid] } })
        await em.nativeDelete(Memo, { uuid: memo.uuid })
    })

    return res.status(204).send()
}

export const getMemoStatus = async (req: Request, res: Response) => {
    const project = req.context?.requestUser?.project as Project
    const { id } = req.params
    const idType = (req.query.id_type as string) || 'memo_uuid'

    const whereClause = idType === 'memo_uuid' ? { uuid: id, project } : { client_reference_id: id, project }

    const memo = await DI.memos.findOne(whereClause, {
        fields: ['uuid', 'processing_status', 'processing_started_at', 'processing_completed_at', 'processing_error'],
    })

    if (!memo) {
        return res.status(404).json({ error: 'Memo not found' })
    }

    const status = memo.processing_status === 'received' ? 'processing' : memo.processing_status

    if (status === 'processed') {
        res.set('Cache-Control', 'public, max-age=31536000, immutable')
    } else if (status === 'error') {
        res.set('Cache-Control', 'public, max-age=86400')
    } else {
        res.set('Cache-Control', 'no-cache')
    }

    return res.status(200).json({
        memo_uuid: memo.uuid,
        status,
        processing_started_at: memo.processing_started_at || null,
        processing_completed_at: memo.processing_completed_at || null,
        error_reason: memo.processing_error || null,
    })
}

export const memoRouter = express.Router({ mergeParams: true })
memoRouter.use(requireProjectAccess())
memoRouter.get('/', listMemos)
memoRouter.post('/', upload.single('file'), handleMulterError, (req: Request, res: Response) =>
    RequestContext.create(DI.orm.em, async () => {
        const project = req.context?.requestUser?.project
        if (!project) {
            return res.status(404).json({ error: 'Project not found' })
        }

        // cloud limits
        if (IS_CLOUD) {
            const isOrgOnFreePlan = await CachedQueries.isOrganizationOnFreePlan(DI.em, project.organization.uuid)
            logger.debug('isOrgOnFreePlan', isOrgOnFreePlan)
            // we only check usage for free plan users because we need to check if the limit has been reached to stop
            // the service. those on non-free plans can continue using us and will pay for the usage.
            if (isOrgOnFreePlan) {
                const usage = await CachedQueries.getOrganizationUsage(DI.em, project.organization.uuid)
                if (usage.memoWrites >= 1000) {
                    return res.status(403).json({
                        error: "You've reached your plan limit of 1000 memo writes. Upgrade your plan to continue creating memos.",
                    })
                }

                if (req.file && req.file.size > 5 * 1024 * 1024) {
                    return res.status(403).json({ error: 'Maximum file upload size on the free plan is 5MB' })
                }
            }
        }

        // route to appropriate handler based on content type
        if (req.file) {
            // Check if the required provider configuration is available
            if (!TEST) {
                if (!S3_BUCKET_NAME) {
                    return res.status(500).json({
                        error: 'S3 configuration is required to use document extraction features',
                    })
                }
                if (DOCUMENT_EXTRACTION_PROVIDER === 'datalab' && !DATALAB_API_KEY) {
                    return res.status(500).json({
                        error: 'DATALAB_API_KEY is required when DOCUMENT_EXTRACTION_PROVIDER is set to "datalab"',
                    })
                }
                if (DOCUMENT_EXTRACTION_PROVIDER === 'docling' && !DOCLING_SERVICE_URL) {
                    return res.status(500).json({
                        error: 'DOCLING_SERVICE_URL is required when DOCUMENT_EXTRACTION_PROVIDER is set to "docling"',
                    })
                }
            }
            return await createFileMemo(req, res)
        }
        return await createPlaintextMemo(req, res)
    })
)
memoRouter.get('/:id/status', [validateMemoOperationRequestMiddleware()], getMemoStatus)
memoRouter.get('/:id', [validateMemoOperationRequestMiddleware()], getMemo)
memoRouter.patch('/:id', [validateMemoOperationRequestMiddleware()], updateMemo)
memoRouter.delete('/:id', [validateMemoOperationRequestMiddleware()], deleteMemo)

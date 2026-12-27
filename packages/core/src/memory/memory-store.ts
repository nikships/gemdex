import * as crypto from 'crypto';
import { Embedding, EmbeddingDocument, EmbeddingVector } from '../embedding';
import {
    VectorDatabase,
    VectorDocument,
    HybridSearchRequest,
    HybridSearchResult,
    throwIfShuttingDown,
} from '../vectordb';
import { envManager } from '../utils/env-manager';
import { RECALL_RRF_K } from '../utils/ranking';
import { DEFAULT_HYGIENE_THRESHOLD, normalizedCentroid, cosine } from '../utils/centroid';
import { chunkMemory, deriveTitle, ChunkOptions } from './chunker';
import { scoreTitleMatches } from './title-match';
import { BlobStore, FileBlobStore } from './blob-store';
import { JsonlExportOutput, writeJsonlBackup } from './export-jsonl';
import {
    AttachmentLimits,
    AttachmentValidationError,
    DEFAULT_ATTACHMENT_LIMITS,
    LOCAL_ATTACHMENT_LIMITS,
    SUPPORTED_MIME_TYPES,
    ValidatedAttachment,
    isEmbeddableAttachmentKind,
    mimeToKind,
    validateAttachments,
} from './attachment-validator';
import {
    AttachmentKind,
    AttachmentCaptionUpdate,
    ImportRecordError,
    ImportRecordsResult,
    Memory,
    MemoryAttachment,
    MemoryAttachmentInput,
    MemorySummary,
    MemoryRecallResult,
    SaveMemoryInput,
    SaveResult,
    SimilarMemoryRef,
    UpdateMemoryInput,
    MemoryExportRecord,
    MemoryExportAttachment,
    AttachmentBytes,
} from './types';
export type { AttachmentBytes } from './types';

/** The local index (EmbeddingGemma 2 via LiteRT-LM Apple Core AI ANE, 768 dimensions). */
export const LOCAL_TEXT_COLLECTION = 'memories_litert_embeddinggemma2_coreai';
/** The index written by earlier MLX EmbeddingGemma 2 releases (768 dimensions). */
export const LEGACY_MLX_EMBEDDINGGEMMA2_COLLECTION = 'memories_mlx_embeddinggemma2_8bit';
/** The index written by earlier BGE-M3 MLX releases (1024 dimensions). */
export const LEGACY_BGE_M3_COLLECTION = 'memories_mlx_bge_m3_8bit';
/** The index written by earlier Gemini-embedded releases (3072 dimensions). */
export const LEGACY_GEMINI_COLLECTION = 'memories';
const DEFAULT_PREVIEW_LENGTH = 200;
const LIST_FETCH_LIMIT = 100000;
/** Texts per embedding request; the LiteRT worker caps a batch at 32. */
const EMBED_BATCH_SIZE = 16;
/**
 * Marks a text row whose vector includes the memory title. Rows without it,
 * including ones older clients keep writing to the shared table, stay
 * searchable and are re-embedded by {@link MemoryStore.migrateLegacy}.
 */
const TITLED_VECTOR = 'titled';
/** Parents re-embedded per commit. */
const TITLE_REFRESH_PARENTS = 32;
/**
 * Save-time similar-memory detection: how many ANN candidates to pull for
 * discovery (cheap, approximate — only used to shortlist parent ids) and how
 * many of those candidates get an exact centroid-vs-centroid rescoring (the
 * one authoritative "similarity" number reported back to the caller).
 */
const SIMILAR_ANN_CANDIDATES = 20;
const SIMILAR_MAX_RESCORED = 8;
const SIMILAR_MAX_RESULTS = 3;

/**
 * Internal mapping between the memory model and the generic hybrid vector
 * store. Each retrieval chunk is one stored row. The generic store's columns
 * are reused as typed, filterable storage slots:
 *
 *   id            -> `${parentId}::${chunkIndex}`       (text chunk row)
 *                 -> `${parentId}::att::${attachIndex}` (image/audio/video row)
 *   vector        -> chunk text or media embedding
 *   content       -> chunk text, or a media row's caption/title (the BM25 target)
 *   relativePath  -> parentId        (filterable: get / list / delete grouping)
 *   startLine     -> chunk/attachment index
 *   endLine       -> chunk/attachment count
 *   fileExtension -> TITLED_VECTOR on text rows embedded with their title, else ""
 *   metadata.json -> { title, fullContent, createdAt, updatedAt, attachments }
 *
 * Recall ranks chunks then resolves + dedupes back to whole parent memories,
 * so the caller never receives a fragment (the "parent document retriever"
 * pattern). Attachment bytes live in the BlobStore and their metadata rides
 * along in `metadata.attachments`. Image/audio/video attachments also get one
 * row each, embedded from their bytes; blob-only `file` attachments never do.
 */
interface StoredAttachment {
    /** Stable within the parent memory (the attachment's index as a string). */
    id: string;
    kind: AttachmentKind;
    mimeType: string;
    byteLength: number;
    caption?: string;
    /** Opaque ref into the BlobStore where the raw bytes live. */
    blobRef: string;
}

interface ParentMeta {
    title: string;
    fullContent: string;
    createdAt: number;
    updatedAt: number;
    attachments: StoredAttachment[];
}

/**
 * One parent memory with every stored row vector it owns (text chunks +
 * attachments). Used by the hygiene feature to cluster similar memories
 * from the vectors already in LanceDB, without any embedding API calls.
 */
export interface ParentVectorData {
    id: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    fullContent: string;
    /** The text-only hygiene judge cannot compare attachment contents. */
    attachmentCount?: number;
    /** All row vectors for this parent (chunks + attachments). */
    vectors: number[][];
}

export interface MemoryStoreConfig {
    /** Text embedding for every write and query. */
    embedding: Embedding;
    vectorDatabase: VectorDatabase;
    /** Index table name. Defaults to {@link LOCAL_TEXT_COLLECTION}. */
    collectionName?: string;
    /**
     * Older indexes in different embedding spaces (e.g. the BGE-M3 and Gemini
     * tables). Their memories stay listable, readable, updatable, deletable and
     * exportable, and {@link MemoryStore.migrateLegacy} moves them into the main
     * index, in this order. They are never searched: their vectors cannot be
     * compared with the main embedding, so recall and hygiene refuse to run
     * while any of them still holds rows rather than silently omitting those
     * memories.
     */
    legacyCollectionNames?: string[];
    /** Chunking parameters; sensible defaults applied when omitted. */
    chunkOptions?: ChunkOptions;
    /** Where attachment bytes are stored. Defaults to `~/.gemdex/blobs`. */
    blobStore?: BlobStore;
    /** Per-modality attachment limits. Defaults to {@link LOCAL_ATTACHMENT_LIMITS}. */
    attachmentLimits?: AttachmentLimits;
}

export class MemoryStore {
    private embedding: Embedding;
    private db: VectorDatabase;
    private collectionName: string;
    private legacyCollectionNames: string[];
    private chunkOptions: ChunkOptions;
    private blobStore: BlobStore;
    private attachmentLimits: AttachmentLimits;
    /** Limits for re-writing attachments that are already stored (update-preserve, import). */
    private preserveLimits: AttachmentLimits;
    private collectionReady?: Promise<void>;

    constructor(config: MemoryStoreConfig) {
        this.embedding = config.embedding;
        this.db = config.vectorDatabase;
        this.collectionName = config.collectionName ?? LOCAL_TEXT_COLLECTION;
        this.legacyCollectionNames = [...(config.legacyCollectionNames ?? [])];
        if (this.legacyCollectionNames.includes(this.collectionName)) {
            throw new Error('A legacy collection must differ from the main collection');
        }
        if (new Set(this.legacyCollectionNames).size !== this.legacyCollectionNames.length) {
            throw new Error('Legacy collections must be distinct');
        }
        this.chunkOptions = config.chunkOptions ?? {};
        this.blobStore = config.blobStore ?? new FileBlobStore();
        this.attachmentLimits = config.attachmentLimits ?? LOCAL_ATTACHMENT_LIMITS;
        this.preserveLimits = MemoryStore.widenLimits(this.attachmentLimits, DEFAULT_ATTACHMENT_LIMITS);
    }

    /**
     * The looser of two limit sets. Earlier Gemini-embedded releases stored
     * media (including PDFs) under the server limits; an edit or restore of
     * such a memory must keep those files rather than fail validation.
     */
    private static widenLimits(a: AttachmentLimits, b: AttachmentLimits): AttachmentLimits {
        return {
            maxImages: Math.max(a.maxImages, b.maxImages),
            maxAudio: Math.max(a.maxAudio, b.maxAudio),
            maxVideo: Math.max(a.maxVideo, b.maxVideo),
            maxPdf: Math.max(a.maxPdf, b.maxPdf),
            maxFiles: Math.max(a.maxFiles, b.maxFiles),
            maxBytesPerAttachment: Math.max(a.maxBytesPerAttachment, b.maxBytesPerAttachment),
            maxAudioSeconds: Math.max(a.maxAudioSeconds, b.maxAudioSeconds),
            maxVideoSeconds: Math.max(a.maxVideoSeconds, b.maxVideoSeconds),
            maxPdfPages: Math.max(a.maxPdfPages, b.maxPdfPages),
            mimeTypes: [...new Set([...(a.mimeTypes ?? SUPPORTED_MIME_TYPES), ...(b.mimeTypes ?? SUPPORTED_MIME_TYPES)])],
        };
    }

    /** True when this store embeds an attachment of this kind and mimeType from its bytes. */
    private embedsAttachment(att: { kind: AttachmentKind; mimeType: string }): boolean {
        return this.embedding.isMultimodal() &&
            isEmbeddableAttachmentKind(att.kind) &&
            (this.attachmentLimits.mimeTypes ?? SUPPORTED_MIME_TYPES).includes(att.mimeType.toLowerCase());
    }

    private getIsHybrid(): boolean {
        return (envManager.get('HYBRID_MODE') ?? 'true').toLowerCase() === 'true';
    }

    /** Ensure the main collection exists (idempotent, deduped). */
    private async ensureCollection(): Promise<void> {
        if (!this.collectionReady) {
            this.collectionReady = (async () => {
                const dimension = this.embedding.getDimension();
                await this.db.createHybridCollection(this.collectionName, dimension, 'Gemdex memory layer');
            })();
        }
        return this.collectionReady;
    }

    private static newId(): string {
        return crypto.randomUUID();
    }

    private get banks(): string[] {
        return [this.collectionName, ...this.legacyCollectionNames];
    }

    private withWriteLock<T>(operation: () => Promise<T>): Promise<T> {
        return this.db.withMemoryWriteLock ? this.db.withMemoryWriteLock(operation) : operation();
    }

    private async queryBanks(filter: string, fields: string[]): Promise<Record<string, any>[]> {
        const rows: Record<string, any>[] = [];
        for (const collection of this.banks) {
            if (!await this.db.hasCollection(collection)) continue;
            // Bulk operations must cover the entire bank, not silently stop at
            // the old 100k-row browse cap (one parent may own many chunks).
            for (const row of await this.db.query(collection, filter, fields)) {
                rows.push({ ...row, bank: collection });
            }
        }
        return rows;
    }

    private static chunkRowId(parentId: string, chunkIndex: number): string {
        return `${parentId}::${chunkIndex}`;
    }

    private static attachmentRowId(parentId: string, attachmentIndex: number): string {
        return `${parentId}::att::${attachmentIndex}`;
    }

    private static escapeLiteral(value: string): string {
        return value.replace(/'/g, "''");
    }

    private metaToRecord(meta: ParentMeta): Record<string, any> {
        return {
            title: meta.title,
            fullContent: meta.fullContent,
            createdAt: meta.createdAt,
            updatedAt: meta.updatedAt,
            attachments: meta.attachments,
        };
    }

    private buildChunkRows(
        parentId: string,
        chunks: string[],
        vectors: EmbeddingVector[],
        meta: ParentMeta,
    ): VectorDocument[] {
        const record = this.metaToRecord(meta);
        return chunks.map((chunk, index) => ({
            id: MemoryStore.chunkRowId(parentId, index),
            vector: vectors[index].vector,
            content: chunk,
            relativePath: parentId,
            startLine: index,
            endLine: chunks.length,
            fileExtension: TITLED_VECTOR,
            metadata: record,
        }));
    }

    /**
     * One row per embedded image/audio/video attachment. Blob-only `file`
     * attachments live in parent metadata + BlobStore and never enter the
     * vector table (no dense/BM25 pollution from multi-MB transcripts).
     */
    private buildAttachmentRows(
        parentId: string,
        stored: StoredAttachment[],
        vectorsByStoredIndex: Map<number, EmbeddingVector>,
        metadata: Record<string, any>,
    ): VectorDocument[] {
        const rows: VectorDocument[] = [];
        for (let index = 0; index < stored.length; index++) {
            const vector = vectorsByStoredIndex.get(index);
            if (!vector) continue;
            rows.push({
                id: MemoryStore.attachmentRowId(parentId, index),
                vector: vector.vector,
                // BM25 text for a media row is its caption, falling back to the title.
                content: stored[index].caption ?? metadata.title,
                relativePath: parentId,
                startLine: index,
                endLine: stored.length,
                fileExtension: '',
                metadata,
            });
        }
        return rows;
    }

    /** Embed media one request at a time: a single video can take the worker seconds. */
    private async embedMedia(
        attachments: { mimeType: string; bytes: Buffer }[],
        purpose: 'document' | 'query',
    ): Promise<EmbeddingVector[]> {
        const vectors: EmbeddingVector[] = [];
        for (const att of attachments) {
            const content = [{ inlineData: { mimeType: att.mimeType, data: att.bytes.toString('base64') } }];
            vectors.push(...await (purpose === 'query'
                ? this.embedding.embedQueryContentBatch(content)
                : this.embedding.embedContentBatch(content)));
        }
        return vectors;
    }

    /**
     * Embed already-stored media one at a time, leaving out any file the model
     * cannot decode: an old blob must not block editing or importing
     * its memory. A skipped file stays a readable blob that is not searchable.
     */
    private async embedStoredMedia(
        attachments: { mimeType: string; bytes: Buffer }[],
    ): Promise<(EmbeddingVector | undefined)[]> {
        const vectors: (EmbeddingVector | undefined)[] = [];
        for (const att of attachments) {
            try {
                vectors.push((await this.embedMedia([att], 'document'))[0]);
            } catch (error) {
                console.warn(`[MemoryStore] Keeping a ${att.mimeType} attachment unsearchable: ${
                    error instanceof Error ? error.message : String(error)}`);
                vectors.push(undefined);
            }
        }
        return vectors;
    }

    private async embedChunks(chunks: EmbeddingDocument[]): Promise<EmbeddingVector[]> {
        // A large parent can contain thousands of chunks. Keep each request
        // bounded without imposing the provider's batch cap on parents.
        const vectors: EmbeddingVector[] = [];
        for (let offset = 0; offset < chunks.length; offset += EMBED_BATCH_SIZE) {
            throwIfShuttingDown();
            vectors.push(...await this.embedding.embedDocuments(chunks.slice(offset, offset + EMBED_BATCH_SIZE)));
        }
        return vectors;
    }

    private rowToParentMeta(metadata: Record<string, any>): ParentMeta {
        const attachments = Array.isArray(metadata.attachments)
            ? metadata.attachments
                .map((raw: unknown) => MemoryStore.normalizeStoredAttachment(raw))
                .filter((a: StoredAttachment | null): a is StoredAttachment => a !== null)
            : [];
        return {
            title: typeof metadata.title === 'string' ? metadata.title : '',
            fullContent: typeof metadata.fullContent === 'string' ? metadata.fullContent : '',
            createdAt: Number(metadata.createdAt) || 0,
            updatedAt: Number(metadata.updatedAt) || 0,
            attachments,
        };
    }

    private static normalizeStoredAttachment(raw: unknown): StoredAttachment | null {
        if (!raw || typeof raw !== 'object') return null;
        const r = raw as Record<string, any>;
        if (typeof r.blobRef !== 'string' || typeof r.mimeType !== 'string') return null;
        const kinds: AttachmentKind[] = ['image', 'audio', 'video', 'pdf', 'file'];
        const kind = kinds.includes(r.kind) ? (r.kind as AttachmentKind) : mimeToKind(r.mimeType);
        if (!kind) return null;
        const caption = typeof r.caption === 'string' && r.caption.length > 0 ? r.caption : undefined;
        return {
            id: typeof r.id === 'string' ? r.id : '0',
            kind,
            mimeType: r.mimeType,
            byteLength: Number(r.byteLength) || 0,
            ...(caption && { caption }),
            blobRef: r.blobRef,
        };
    }

    private static toPublicAttachments(stored: StoredAttachment[]): MemoryAttachment[] {
        return stored.map((a) => ({
            id: a.id,
            kind: a.kind,
            mimeType: a.mimeType,
            byteLength: a.byteLength,
            ...(a.caption && { caption: a.caption }),
        }));
    }

    private static resolveTitle(
        explicit: string | undefined,
        content: string,
        attachments: { kind: AttachmentKind; caption?: string }[],
    ): string {
        const trimmed = explicit?.trim();
        if (trimmed) return trimmed;
        if (content.trim().length > 0) return deriveTitle(content);
        // Media-only memory: derive from the first caption, else a kind summary.
        const captioned = attachments.find((a) => a.caption && a.caption.trim().length > 0);
        if (captioned?.caption) return deriveTitle(captioned.caption);
        if (attachments.length === 1) return `${attachments[0].kind} attachment`;
        if (attachments.length > 1) return `${attachments.length} attachments`;
        return deriveTitle(content);
    }

    /**
     * The single write path shared by save/update/import. Overwrites any rows +
     * blobs already under `id` (in either index), then persists the supplied
     * text + attachments into the main index. Every attachment is stored as a
     * blob; image/audio/video attachments are also embedded from their bytes
     * into one row each. New media the store cannot embed is refused.
     * `preserveMedia` (update-preserve and import) re-writes files that are
     * already stored: it validates against the looser of the store and server
     * limits, and keeps any file it cannot embed as an unsearchable blob. On an
     * update with explicit attachments, inputs matching a `storedAttachments`
     * entry by id and mimeType get the same treatment; the rest are new files.
     * Throws if the resulting memory would be completely empty.
     *
     * Also returns the vectors it just computed so `save` can reuse them for
     * similar-memory detection with zero extra embedding calls.
     */
    private async writeMemory(
        id: string,
        content: string,
        explicitTitle: string | undefined,
        attachmentsInput: MemoryAttachmentInput[],
        createdAt: number,
        updatedAt: number,
        options: { preserveMedia?: boolean; storedAttachments?: StoredAttachment[] } = {},
    ): Promise<{ memory: Memory; vectors: EmbeddingVector[] }> {
        const text = content ?? '';
        // An input re-sending a file this memory already stores (same id and
        // mimeType) is held to the stored-file rules, so re-sending a legacy PDF
        // alongside a newly added image does not fail the update.
        const stored = new Set((options.storedAttachments ?? []).map((att) => `${att.id}\n${att.mimeType.toLowerCase()}`));
        const preserved = attachmentsInput.map((att) => options.preserveMedia === true ||
            (typeof att?.id === 'string' && typeof att.mimeType === 'string' &&
                stored.has(`${att.id.trim()}\n${att.mimeType.toLowerCase()}`)));
        const validated = attachmentsInput.length > 0
            ? await validateAttachments(attachmentsInput, preserved.some(Boolean) ? this.preserveLimits : this.attachmentLimits)
            : [];

        const accepted = this.attachmentLimits.mimeTypes ?? SUPPORTED_MIME_TYPES;
        validated.forEach((att, index) => {
            if (preserved[index]) return;
            if (!accepted.includes(att.mimeType.toLowerCase())) {
                throw new AttachmentValidationError(
                    `Unsupported attachment mimeType '${att.mimeType}'. Supported: ${accepted.join(', ')}.`,
                );
            }
            if (isEmbeddableAttachmentKind(att.kind) && !this.embedsAttachment(att)) {
                throw new AttachmentValidationError(
                    `${att.mimeType} attachments need a multimodal embedding model; ` +
                    `the current ${this.embedding.getProvider()} model only embeds text.`,
                );
            }
        });
        const embeddable: ValidatedAttachment[] = validated.filter((att) => this.embedsAttachment(att));

        // Guard BEFORE any destructive work: an empty payload must never wipe an
        // existing memory on an update/import overwrite.
        if (text.trim().length === 0 && validated.length === 0) {
            throw new Error('Cannot persist an empty memory (no content and no attachments)');
        }

        const title = MemoryStore.resolveTitle(explicitTitle, text, validated);

        // Embed FIRST — the failure-prone step. Computing the vectors before
        // deleting the prior rows/blobs means a failed update/import leaves the
        // existing memory intact instead of destroying it.
        let chunks = text.trim().length > 0 ? chunkMemory(text, this.chunkOptions) : [];
        const mediaResults: (EmbeddingVector | undefined)[] = [];
        for (const att of embeddable) {
            mediaResults.push(preserved[validated.indexOf(att)]
                ? (await this.embedStoredMedia([att]))[0]
                : (await this.embedMedia([att], 'document'))[0]);
        }
        const vectorsByStoredIndex = new Map<number, EmbeddingVector>();
        for (let i = 0; i < embeddable.length; i++) {
            const vector = mediaResults[i];
            if (vector) vectorsByStoredIndex.set(validated.indexOf(embeddable[i]), vector);
        }
        const mediaVectors = [...vectorsByStoredIndex.values()];
        // A memory with no text and no embedded media still needs one row for
        // get/list/delete grouping — index the title only, never a file body.
        if (chunks.length === 0 && mediaVectors.length === 0) chunks = [title];
        const chunkVectors = await this.embedChunks(chunks.map(chunk => ({ title, text: chunk })));
        await this.ensureCollection();

        // Keep a rollback snapshot when the prior rows may live in a legacy
        // index: no table can transactionally commit another's rows or the
        // blob store.
        const previous = this.legacyCollectionNames.length ? await this.queryBanks(
            `relativePath == '${MemoryStore.escapeLiteral(id)}'`,
            ['id', 'vector', 'content', 'relativePath', 'startLine', 'endLine', 'fileExtension', 'metadata'],
        ) : [];
        const previousMeta = previous.length ? this.rowToParentMeta(this.parseMetadata(previous[0].metadata)) : null;
        const previousBlobs = await Promise.all((previousMeta?.attachments ?? []).map(async att => ({
            id: att.id, bytes: await this.blobStore.get(att.blobRef),
        })));

        try {
            // Embedding succeeded — only now clear prior state.
            await this.deleteChunkRows(id);
            await this.blobStore.deleteParent(id);
            // Preserve caller-supplied attachment ids (e.g. "transcript") for idempotent re-import.
            const usedIds = new Set<string>();
            const stored: StoredAttachment[] = [];
            for (let i = 0; i < validated.length; i++) {
                const att = validated[i];
                const requestedId = attachmentsInput[i]?.id?.trim();
                let attachmentId = requestedId && requestedId.length > 0 ? requestedId : String(i);
                if (usedIds.has(attachmentId)) {
                    attachmentId = `${attachmentId}-${i}`;
                }
                usedIds.add(attachmentId);
                const blobRef = await this.blobStore.put(id, attachmentId, att.bytes);
                stored.push({
                    id: attachmentId,
                    kind: att.kind,
                    mimeType: att.mimeType,
                    byteLength: att.byteLength,
                    ...(att.caption && { caption: att.caption }),
                    blobRef,
                });
            }

            const meta: ParentMeta = { title, fullContent: text, createdAt, updatedAt, attachments: stored };
            await this.db.insertHybrid(this.collectionName, [
                ...this.buildChunkRows(id, chunks, chunkVectors, meta),
                ...this.buildAttachmentRows(id, stored, vectorsByStoredIndex, meta),
            ]);

            return {
                memory: {
                    id,
                    title,
                    content: text,
                    attachments: MemoryStore.toPublicAttachments(stored),
                    createdAt,
                    updatedAt,
                },
                vectors: [...chunkVectors, ...mediaVectors],
            };
        } catch (error) {
            // Don't leave orphan blobs behind if blob writes or the insert failed.
            await this.deleteChunkRows(id).catch(() => undefined);
            await this.blobStore.deleteParent(id).catch(() => undefined);
            for (const blob of previousBlobs) await this.blobStore.put(id, blob.id, blob.bytes);
            for (const bank of this.banks) {
                const documents = previous.filter(row => row.bank === bank).map(row => ({
                    ...row,
                    vector: Array.from(row.vector as Iterable<number>),
                    metadata: this.parseMetadata(row.metadata),
                } as VectorDocument));
                if (documents.length) await this.db.insertHybrid(bank, documents);
            }
            throw error;
        }
    }

    /**
     * Persist a new memory. Text is chunked + embedded; each image/audio/video
     * attachment is embedded as its own row; every attachment's bytes are
     * stored as a blob on disk. Returns the
     * created memory (including the resolved title + attachment metadata) plus
     * advisory `similar` candidates when save-time detection finds any.
     *
     * Detection runs AFTER the write succeeds (the saved memory itself is the
     * priority, and this keeps `writeMemory`'s shared save/update/import
     * semantics untouched) and is wrapped in try/catch: a detection failure of
     * any kind can never fail or delay-fail the save — see `findSimilarParents`.
     */
    async save(input: SaveMemoryInput): Promise<SaveResult> {
        return this.withWriteLock(() => this.saveUnlocked(input));
    }

    private async saveUnlocked(input: SaveMemoryInput): Promise<SaveResult> {
        const content = input.content ?? '';
        const attachmentsInput = input.attachments ?? [];
        if (content.trim().length === 0 && attachmentsInput.length === 0) {
            throw new Error('Cannot save an empty memory (provide content or at least one attachment)');
        }
        const id = MemoryStore.newId();
        const now = Date.now();
        const { memory, vectors } = await this.writeMemory(id, content, input.title, attachmentsInput, now, now);

        let similar: SimilarMemoryRef[] = [];
        try {
            similar = await this.findSimilarParents(vectors.map(v => v.vector), id);
        } catch (error) {
            // Advisory only — never let detection failure taint a successful save.
            console.error('[MemoryStore] Save-time similar-memory detection failed:', error);
        }

        return { ...memory, ...(similar.length > 0 && { similar }) };
    }

    /** Read the `GEMDEX_SIMILAR_THRESHOLD` override, validating it fails fast. */
    private static resolveSimilarThreshold(): number {
        const raw = envManager.get('GEMDEX_SIMILAR_THRESHOLD');
        if (raw === undefined) return DEFAULT_HYGIENE_THRESHOLD;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
            throw new Error(
                `Invalid GEMDEX_SIMILAR_THRESHOLD '${raw}': must be a number in (0, 1].`,
            );
        }
        return parsed;
    }

    /**
     * Save-time similar-memory/conflict detection. Reuses the vectors `save`
     * already computed for the new memory — zero extra embedding/network
     * calls, one local ANN query plus a handful of filtered reads. Semantics
     * intentionally match memory hygiene (`hygiene/candidate-finder.ts`):
     * centroid-vs-centroid cosine similarity over a memory's row vectors, at
     * the same default threshold (`DEFAULT_HYGIENE_THRESHOLD`) — one mental
     * model for "similar" across the product.
     *
     * Disabled entirely when `GEMDEX_SIMILAR_ON_SAVE` is `'false'` (on by
     * default — purely additive). Returns `[]` on an empty/nonexistent
     * collection or when the new memory has no vectors (e.g. import paths
     * never call this at all). `excludeId` drops the just-saved memory itself
     * out of its own candidate list.
     */
    private async findSimilarParents(newVectors: number[][], excludeId: string): Promise<SimilarMemoryRef[]> {
        const collection = this.collectionName;
        const enabled = (envManager.get('GEMDEX_SIMILAR_ON_SAVE') ?? 'true').toLowerCase() !== 'false';
        if (!enabled || newVectors.length === 0) return [];

        const threshold = MemoryStore.resolveSimilarThreshold();

        const exists = await this.db.hasCollection(collection);
        if (!exists) return [];

        const centroid = normalizedCentroid(newVectors);

        // Candidate discovery: the ANN score itself is only used to shortlist
        // parent ids, never as the reported similarity (metric-agnostic — the
        // exact score always comes from the centroid-vs-centroid rescoring below).
        const annHits = await this.db.search(collection, centroid, { topK: SIMILAR_ANN_CANDIDATES });
        const candidateIds: string[] = [];
        const seen = new Set<string>();
        for (const hit of annHits) {
            const parentId = hit.document.relativePath;
            if (!parentId || parentId === excludeId || seen.has(parentId)) continue;
            seen.add(parentId);
            candidateIds.push(parentId);
            if (candidateIds.length >= SIMILAR_MAX_RESCORED) break;
        }
        if (candidateIds.length === 0) return [];

        // Exact scoring: rebuild each candidate's own centroid from ALL of its
        // row vectors (reusing the row-reading/vector-coercion pattern from
        // `listParentsWithVectors`/`updateAttachmentCaptions`) and compare.
        // Candidates are independent reads, so run them concurrently
        // (≤ `SIMILAR_MAX_RESCORED` at once) to keep the save path fast.
        const scored = await Promise.all(candidateIds.map(async (parentId): Promise<SimilarMemoryRef | null> => {
            const filter = `relativePath == '${MemoryStore.escapeLiteral(parentId)}'`;
            const rows = await this.db.query(
                collection,
                filter,
                ['vector', 'metadata'],
                LIST_FETCH_LIMIT,
            );
            if (rows.length === 0) return null;
            const parentVectors = rows.map((row) =>
                Array.isArray(row.vector) ? (row.vector as number[]) : Array.from(row.vector as Iterable<number>));
            const parentCentroid = normalizedCentroid(parentVectors);
            const similarity = cosine(centroid, parentCentroid);
            if (similarity < threshold) return null;
            const meta = this.rowToParentMeta(this.parseMetadata(rows[0].metadata));
            return { id: parentId, title: meta.title, similarity, updatedAt: meta.updatedAt };
        }));

        return scored
            .filter((r): r is SimilarMemoryRef => r !== null)
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, SIMILAR_MAX_RESULTS);
    }

    /**
     * Retrieve memories by a natural-language query and/or example media
     * (image / audio / video). Each query signal becomes its own ranked branch:
     * text takes the hybrid (dense + BM25) path; each query attachment is
     * embedded with the query prompt and runs a dense branch in the same shared
     * space, so it matches text and media rows alike. More than one branch is
     * fused with RRF (scale-free, like the hybrid text path), then resolved to
     * full parent memories and deduped by parent id. Pure relevance ranking.
     *
     * `query` is optional when at least one query attachment is supplied.
     * Query attachments need a multimodal embedding and may not be blob-only
     * files. Throws while the legacy index still holds memories, because they
     * cannot be searched and silently leaving them out would look like data loss.
     */
    async recall(
        query?: string,
        limit = 10,
        queryAttachments?: MemoryAttachmentInput[],
    ): Promise<MemoryRecallResult[]> {
        const trimmed = (query ?? '').trim();
        const attachmentsInput = queryAttachments ?? [];
        if (trimmed.length === 0 && attachmentsInput.length === 0) return [];

        // Validate query media before the empty-store shortcut, so a misuse
        // fails clearly rather than silently returning [] on an empty store.
        const validatedQuery = attachmentsInput.length > 0
            ? await validateAttachments(attachmentsInput, this.attachmentLimits)
            : [];
        const file = validatedQuery.find((att) => !isEmbeddableAttachmentKind(att.kind));
        if (file) {
            throw new AttachmentValidationError(
                `Recall by ${file.mimeType} is not supported: search with an image, audio or video file, or put the text in the query.`,
            );
        }
        if (validatedQuery.length > 0 && !this.embedding.isMultimodal()) {
            throw new AttachmentValidationError(
                `Recall by media needs a multimodal embedding model; the current ${this.embedding.getProvider()} model only embeds text.`,
            );
        }
        await this.assertNoLegacyRows('search');

        if (!await this.db.hasCollection(this.collectionName) ||
            (await this.db.query(this.collectionName, '', ['id'], 1)).length === 0) return [];

        // Over-fetch chunks so that after dedupe-by-parent we still have enough
        // distinct memories to satisfy `limit`.
        const chunkLimit = Math.max(limit * 4, 20);
        // Text only: keep the per-branch subScores that callers show beneath hits.
        if (validatedQuery.length === 0) {
            return this.resolveHitsToParents(await this.searchText(trimmed, chunkLimit), limit);
        }

        const rankedLists: HybridSearchResult[][] = [];
        if (trimmed.length > 0) rankedLists.push(await this.searchText(trimmed, chunkLimit));
        for (const vector of await this.embedMedia(validatedQuery, 'query')) {
            const dense = await this.db.search(this.collectionName, vector.vector, { topK: chunkLimit });
            rankedLists.push(dense.map((r) => ({ document: r.document, score: r.score })));
        }
        return this.resolveHitsToParents(MemoryStore.fuseByRrf(rankedLists), limit);
    }

    /**
     * Reciprocal Rank Fusion across branch result lists. Each row's score is
     * the sum of `1 / (k + rank)` over the lists that surfaced it (1-based
     * rank), deduped at the row level. Scale-free, so a dense media branch and
     * a fused text branch combine without score normalization.
     */
    private static fuseByRrf(lists: HybridSearchResult[][], k = RECALL_RRF_K): HybridSearchResult[] {
        const byRow = new Map<string, HybridSearchResult>();
        for (const list of lists) {
            const seen = new Set<string>();
            let rank = 0;
            for (const hit of list) {
                const rowId = hit.document.id;
                if (!rowId || seen.has(rowId)) continue;
                seen.add(rowId);
                const contribution = 1 / (k + ++rank);
                const existing = byRow.get(rowId);
                if (existing) existing.score += contribution;
                else byRow.set(rowId, { document: hit.document, score: contribution });
            }
        }
        return Array.from(byRow.values()).sort((a, b) => b.score - a.score);
    }

    /** One text branch: hybrid (dense + BM25 + titles) when enabled, else dense-only. */
    private async searchText(trimmed: string, chunkLimit: number): Promise<HybridSearchResult[]> {
        if (this.getIsHybrid()) {
            const [queryEmbedding, titleRows] = await Promise.all([
                this.embedding.embedQuery(trimmed),
                this.loadTitleRows(),
            ]);
            const requests: HybridSearchRequest[] = [
                { data: queryEmbedding.vector, anns_field: 'vector', param: {}, limit: chunkLimit },
                { data: trimmed, anns_field: 'sparse_vector', param: {}, limit: chunkLimit },
            ];
            const hits = await this.db.hybridSearch(this.collectionName, requests, {
                rerank: { strategy: 'rrf', params: { k: RECALL_RRF_K } },
                limit: chunkLimit,
            });
            return MemoryStore.addTitleMatches(trimmed, hits, titleRows).slice(0, chunkLimit);
        }
        const queryEmbedding = await this.embedding.embedQuery(trimmed);
        const dense = await this.db.search(this.collectionName, queryEmbedding.vector, { topK: chunkLimit });
        return dense.map((r) => ({ document: r.document, score: r.score }));
    }

    /** One row per parent, carrying the shared metadata that holds its title. */
    private async loadTitleRows(): Promise<Map<string, VectorDocument>> {
        // Every row repeats the full body in its metadata. First chunks plus media
        // rows cover every parent without reading that copy once per chunk.
        const rows = await this.db.query(
            this.collectionName, "startLine == 0 OR id LIKE '%::att::%'", ['id', 'relativePath', 'metadata']);
        const byParent = new Map<string, VectorDocument>();
        for (const row of rows) {
            const parentId = row.relativePath as string;
            if (!parentId || byParent.has(parentId)) continue;
            byParent.set(parentId, {
                id: row.id as string,
                vector: [],
                content: '',
                relativePath: parentId,
                startLine: 0,
                endLine: 0,
                fileExtension: '',
                metadata: this.parseMetadata(row.metadata),
            });
        }
        return byParent;
    }

    /** Raise each title match's best row, adding a row for parents the body search missed. */
    private static addTitleMatches(
        query: string,
        hits: HybridSearchResult[],
        titleRows: Map<string, VectorDocument>,
    ): HybridSearchResult[] {
        const titles = new Map(Array.from(titleRows, ([id, row]) => [id, String(row.metadata.title ?? '')]));
        const remaining = scoreTitleMatches(query, titles);
        // Hits arrive best first, so the first row seen per parent is its best.
        const ranked = hits.map((hit) => {
            const parentId = hit.document.relativePath;
            const titleScore = remaining.get(parentId);
            if (titleScore === undefined) return hit;
            remaining.delete(parentId);
            return { ...hit, score: hit.score + titleScore };
        });
        for (const [parentId, score] of remaining) ranked.push({ document: titleRows.get(parentId)!, score });
        return ranked.sort((a, b) => b.score - a.score);
    }

    private async migrationParents(): Promise<{
        /** Every parent needing work. */
        parents: Set<string>;
        /** The subset whose only problem is text vectors that omit the title. */
        untitled: Set<string>;
        requiresReembedding: boolean;
    }> {
        const parents = new Set<string>();
        const untitled = new Set<string>();
        for (const legacy of this.legacyCollectionNames) {
            if (!await this.db.hasCollection(legacy)) continue;
            const rows = await this.db.query(legacy, '', ['relativePath']);
            for (const row of rows) if (row.relativePath) parents.add(row.relativePath as string);
        }
        const requiresReembedding = parents.size > 0;
        if (await this.db.hasCollection(this.collectionName)) {
            // fullContent is duplicated in every chunk's metadata. Scan only keys,
            // then inspect one representative per parent, even for partial parents
            // lacking ::0. Don't load vectors, chunk text or blobs for status.
            const current = new Map<string, { representative: string; mediaIds: Set<string> }>();
            for (const { id, relativePath, fileExtension } of await this.db.query(
                this.collectionName, '', ['id', 'relativePath', 'fileExtension'])) {
                if (parents.has(relativePath)) continue; // already counted in an old space
                let parent = current.get(relativePath);
                if (!parent) {
                    parent = { representative: id, mediaIds: new Set() };
                    current.set(relativePath, parent);
                }
                if (id.startsWith(`${relativePath}::att::`)) parent.mediaIds.add(id);
                else if (fileExtension !== TITLED_VECTOR) untitled.add(relativePath);
            }
            // Filter on keys alone: Lance can fetch metadata *after* the ID scan.
            // Filtering on JSON text would instead read every duplicated body.
            const ids = this.embedding.isMultimodal()
                ? [...new Set(Array.from(current.values(), p => p.representative))]
                : [];
            const batchSize = 64;
            for (let i = 0; i < ids.length; i += batchSize) {
                const batch = ids.slice(i, i + batchSize).map(id => `'${MemoryStore.escapeLiteral(id)}'`);
                const rows = await this.db.query(this.collectionName, `id IN (${batch.join(',')})`,
                    ['id', 'relativePath', 'metadata']);
                for (const { id, relativePath, metadata } of rows) {
                    const parent = current.get(relativePath);
                    // id alone is not unique across portable parents.
                    if (!parent || parent.representative !== id) continue;
                    const { attachments } = this.rowToParentMeta(this.parseMetadata(metadata));
                    if (this.missingMediaIndices(relativePath, attachments, parent.mediaIds).length) parents.add(relativePath);
                }
            }
        }
        for (const parentId of parents) untitled.delete(parentId);
        for (const parentId of untitled) parents.add(parentId);
        return { parents, untitled, requiresReembedding };
    }

    /** Distinct parents needing work, including untitled text vectors; only incompatible older spaces block recall. */
    async migrationStatus(): Promise<{ legacyMemories: number; requiresReembedding: boolean }> {
        const { parents, requiresReembedding } = await this.migrationParents();
        return { legacyMemories: parents.size, requiresReembedding };
    }

    async countLegacyMemories(): Promise<number> {
        return (await this.migrationStatus()).legacyMemories;
    }

    private async assertNoLegacyRows(action: string): Promise<void> {
        for (const legacy of this.legacyCollectionNames) {
            if (!await this.db.hasCollection(legacy)) continue;
            if ((await this.db.query(legacy, '', ['id'], 1)).length === 0) continue;
            throw new Error(
                `Cannot ${action} yet: some memories are still in an older embedding index. ` +
                'Run `npx gemdex-mcp migrate` (or Settings → Migrate in the desktop app) to re-embed them locally.',
            );
        }
    }

    /**
     * Resolve ranked chunk rows back to full parent memories,
     * keeping the best-scoring row per parent so a caller never receives a
     * fragment. Results stay ranked by fused relevance.
     */
    private resolveHitsToParents(hits: HybridSearchResult[], limit: number): MemoryRecallResult[] {
        const byParent = new Map<string, MemoryRecallResult>();
        for (const hit of hits) {
            const parentId = hit.document.relativePath;
            if (!parentId) continue;
            const meta = this.rowToParentMeta(hit.document.metadata);
            const existing = byParent.get(parentId);
            if (!existing || hit.score > existing.score) {
                byParent.set(parentId, {
                    id: parentId,
                    title: meta.title,
                    content: meta.fullContent,
                    attachments: MemoryStore.toPublicAttachments(meta.attachments),
                    createdAt: meta.createdAt,
                    updatedAt: meta.updatedAt,
                    score: hit.score,
                    ...(hit.subScores && { subScores: hit.subScores }),
                });
            }
        }

        return Array.from(byParent.values())
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
    }

    /**
     * Revise an existing memory in place under the same id. Omitted fields are
     * preserved: leaving out `content` keeps the prior text, leaving out
     * `attachments` keeps the prior attachments (including media stored by
     * earlier releases). Bumps updatedAt, preserves createdAt. Throws if the id
     * does not exist.
     */
    async update(id: string, input: UpdateMemoryInput): Promise<Memory> {
        return this.withWriteLock(() => this.updateUnlocked(id, input));
    }

    private async updateUnlocked(id: string, input: UpdateMemoryInput): Promise<Memory> {
        const existing = await this.loadParentMeta(id);
        if (!existing) {
            throw new Error(`Memory not found: ${id}`);
        }

        const content = input.content ?? existing.fullContent;
        const preserveMedia = input.attachments === undefined;
        const storedAttachments = existing.attachments;
        const attachmentsInput = input.attachments ?? await this.attachmentsToInput(existing.attachments);
        const title = input.title ?? existing.title;

        if ((content ?? '').trim().length === 0 && attachmentsInput.length === 0) {
            throw new Error('Cannot update a memory to empty content (provide content or at least one attachment)');
        }

        const now = Date.now();
        const { memory } = await this.writeMemory(
            id, content, title, attachmentsInput, existing.createdAt, now, { preserveMedia, storedAttachments });
        return memory;
    }

    /**
     * Update only attachment captions without re-embedding. Editing a caption
     * is pure metadata, so this reads every stored row for the memory back WITH
     * its `vector` column, rewrites only the caption-derived fields (the BM25
     * `content` of legacy media rows + the shared `attachments`/`updatedAt`
     * metadata), and re-inserts the rows with their original vectors intact.
     * Blobs are never touched.
     *
     * Captions are matched by attachment id; an empty/whitespace caption clears
     * it (its BM25 text falls back to the title). Throws if the memory does not
     * exist, or if a supplied caption id matches no attachment.
     */
    async updateAttachmentCaptions(id: string, captions: AttachmentCaptionUpdate[]): Promise<Memory> {
        return this.withWriteLock(() => this.updateAttachmentCaptionsUnlocked(id, captions));
    }

    private async updateAttachmentCaptionsUnlocked(id: string, captions: AttachmentCaptionUpdate[]): Promise<Memory> {
        const filter = `relativePath == '${MemoryStore.escapeLiteral(id)}'`;
        const rows = await this.queryBanks(filter,
            ['id', 'vector', 'content', 'relativePath', 'startLine', 'endLine', 'fileExtension', 'metadata']);
        if (rows.length === 0) {
            throw new Error(`Memory not found: ${id}`);
        }

        const meta = this.rowToParentMeta(this.parseMetadata(rows[0].metadata));

        // Map attachment id -> trimmed new caption (empty string => clear).
        const updates = new Map<string, string | undefined>();
        const knownIds = new Set(meta.attachments.map((a) => a.id));
        for (const update of captions) {
            if (!knownIds.has(update.id)) {
                throw new Error(`Attachment not found on memory ${id}: ${update.id}`);
            }
            const trimmed = update.caption?.trim();
            updates.set(update.id, trimmed ? trimmed : undefined);
        }

        const attachments: StoredAttachment[] = meta.attachments.map((att) => {
            if (!updates.has(att.id)) return att;
            const caption = updates.get(att.id);
            // Rebuild without spreading `att` so an undefined caption clears it.
            return {
                id: att.id,
                kind: att.kind,
                mimeType: att.mimeType,
                byteLength: att.byteLength,
                ...(caption && { caption }),
                blobRef: att.blobRef,
            };
        });

        const newMeta: ParentMeta = { ...meta, attachments, updatedAt: Date.now() };
        const record = this.metaToRecord(newMeta);

        // Rebuild every row reusing its existing vector — NO embedding call.
        const rebuilt: VectorDocument[] = rows.map((row) => {
            const rowId = row.id as string;
            const vector = Array.isArray(row.vector)
                ? (row.vector as number[])
                : Array.from(row.vector as Iterable<number>);
            const isAttachmentRow = rowId.startsWith(`${id}::att::`);
            // Legacy media rows: BM25 text = new caption (resolved by the row's
            // attachment index, stored in startLine) or the title. Chunk rows: preserve the stored chunk text verbatim.
            const content = isAttachmentRow
                ? attachments[Number(row.startLine)]?.caption ?? newMeta.title
                : (row.content as string);
            return {
                id: rowId,
                vector,
                content,
                relativePath: row.relativePath as string,
                startLine: Number(row.startLine) || 0,
                endLine: Number(row.endLine) || 0,
                fileExtension: typeof row.fileExtension === 'string' ? row.fileExtension : '',
                metadata: record,
            };
        });

        try {
            for (const bank of this.banks) {
                const bankRows = rebuilt.filter((_, index) => rows[index].bank === bank);
                if (!bankRows.length) continue;
                await this.db.delete(bank, bankRows.map(row => row.id), filter);
                await this.db.insertHybrid(bank, bankRows);
            }
        } catch (error) {
            // Restore every bank's original metadata if a later bank failed.
            for (const bank of this.banks) {
                const original = rows.filter(row => row.bank === bank).map(row => ({
                    ...row, vector: Array.from(row.vector as Iterable<number>),
                    metadata: this.parseMetadata(row.metadata),
                } as VectorDocument));
                if (!original.length) continue;
                await this.db.delete(bank, original.map(row => row.id), filter);
                await this.db.insertHybrid(bank, original);
            }
            throw error;
        }

        return {
            id,
            title: newMeta.title,
            content: newMeta.fullContent,
            attachments: MemoryStore.toPublicAttachments(attachments),
            createdAt: newMeta.createdAt,
            updatedAt: newMeta.updatedAt,
        };
    }

    /** Fetch a single full memory by id, or null if absent. */
    async get(id: string): Promise<Memory | null> {
        const meta = await this.loadParentMeta(id);
        if (!meta) return null;
        return {
            id,
            title: meta.title,
            content: meta.fullContent,
            attachments: MemoryStore.toPublicAttachments(meta.attachments),
            createdAt: meta.createdAt,
            updatedAt: meta.updatedAt,
        };
    }

    /** Read the raw bytes of one attachment, or null if the memory/blob is gone. */
    async readAttachment(memoryId: string, attachmentId: string): Promise<AttachmentBytes | null> {
        const meta = await this.loadParentMeta(memoryId);
        if (!meta) return null;
        const att = meta.attachments.find((a) => a.id === attachmentId);
        if (!att) return null;
        try {
            const data = await this.blobStore.get(att.blobRef);
            return {
                mimeType: att.mimeType,
                byteLength: att.byteLength,
                ...(att.caption && { caption: att.caption }),
                data,
            };
        } catch {
            return null;
        }
    }

    /** Load the shared parent metadata for an id from any one of its rows. */
    private async loadParentMeta(id: string): Promise<ParentMeta | null> {
        const filter = `relativePath == '${MemoryStore.escapeLiteral(id)}'`;
        const rows = await this.queryBanks(filter, ['relativePath', 'metadata', 'startLine']);
        if (rows.length === 0) return null;
        return this.rowToParentMeta(this.parseMetadata(rows[0].metadata));
    }

    /** List all memories (sorted by updatedAt desc) for browsing. */
    async list(): Promise<MemorySummary[]> {
        const rows = await this.queryBanks('', ['relativePath', 'metadata']);

        const byParent = new Map<string, ParentMeta>();
        for (const row of rows) {
            const parentId = row.relativePath as string;
            if (!parentId || byParent.has(parentId)) continue;
            byParent.set(parentId, this.rowToParentMeta(this.parseMetadata(row.metadata)));
        }

        return Array.from(byParent.entries())
            .map(([id, meta]) => ({
                id,
                title: meta.title,
                preview: this.previewFor(meta),
                attachments: MemoryStore.toPublicAttachments(meta.attachments),
                createdAt: meta.createdAt,
                updatedAt: meta.updatedAt,
            }))
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    /**
     * List every parent memory together with ALL of its stored row vectors.
     * Reads straight from LanceDB — no embedding calls — so hygiene clustering
     * can reuse the vectors already computed.
     */
    async listParentsWithVectors(): Promise<ParentVectorData[]> {
        await this.assertNoLegacyRows('check memory hygiene');
        if (!await this.db.hasCollection(this.collectionName)) return [];
        const rows = await this.db.query(this.collectionName, '', ['id', 'vector', 'relativePath', 'metadata'], LIST_FETCH_LIMIT);

        const byParent = new Map<string, ParentVectorData>();
        for (const row of rows) {
            const parentId = row.relativePath as string;
            if (!parentId) continue;
            // Vectors may round-trip as Arrow arrays — coerce like the caption path.
            const vector = Array.isArray(row.vector)
                ? (row.vector as number[])
                : Array.from(row.vector as Iterable<number>);
            const existing = byParent.get(parentId);
            if (existing) {
                existing.vectors.push(vector);
                continue;
            }
            const meta = this.rowToParentMeta(this.parseMetadata(row.metadata));
            byParent.set(parentId, {
                id: parentId,
                title: meta.title,
                createdAt: meta.createdAt,
                updatedAt: meta.updatedAt,
                fullContent: meta.fullContent,
                attachmentCount: meta.attachments.length,
                vectors: [vector],
            });
        }
        return Array.from(byParent.values());
    }

    /** Delete a memory (all its rows in either index and its blobs). No-op if absent. */
    async delete(id: string): Promise<void> {
        return this.withWriteLock(async () => {
            await this.deleteChunkRows(id);
            await this.blobStore.deleteParent(id);
        });
    }

    /**
     * Fill missing media rows in the current index and migrate incompatible old
     * indexes. Keep existing destination rows (including text-only title rows).
     * Re-embed text rows whose vectors predate titles. Never rewrite blobs. Retire a parent's old rows only once its destination
     * rows are complete, so a failed blob read, embed or delete is retryable.
     */
    async migrateLegacy(onProgress?: (completed: number, total: number) => void): Promise<void> {
        if (!this.db.withMemoryWriteLock) throw new Error('Migration requires cross-process write locking');
        if (!this.db.upsertHybrid) throw new Error('Migration requires atomic vector upsert support');
        const { untitled, completed, total, failures } =
            await this.withWriteLock(() => this.migrateLegacyUnlocked(onProgress));
        await this.refreshUntitledRows([...untitled], (count) => onProgress?.(completed + count, total));
        if (failures.length) {
            const noun = failures.length === 1 ? 'attachment' : 'attachments';
            throw new Error(`Could not restore ${failures.length} media ${noun}. Restore missing or damaged originals ` +
                `from backup if needed, then retry. ${failures.slice(0, 3).join('; ')}`);
        }
    }

    private async refreshUntitledRows(parentIds: string[], onProgress: (completed: number) => void): Promise<void> {
        for (let i = 0; i < parentIds.length; i += TITLE_REFRESH_PARENTS) {
            const batch = parentIds.slice(i, i + TITLE_REFRESH_PARENTS);
            const filter = `relativePath IN (${batch.map(id => `'${MemoryStore.escapeLiteral(id)}'`).join(',')})`;
            const readUntitled = async () => (await this.db.query(this.collectionName, filter,
                ['id', 'content', 'relativePath', 'startLine', 'endLine', 'fileExtension', 'metadata']))
                .filter(row => row.fileExtension !== TITLED_VECTOR && !row.id.startsWith(`${row.relativePath}::att::`))
                .map(row => ({ ...row, metadata: this.parseMetadata(row.metadata) }) as Omit<VectorDocument, 'vector'>);
            const vectorKey = (row: Omit<VectorDocument, 'vector'>) =>
                JSON.stringify([row.relativePath, row.id, this.rowToParentMeta(row.metadata).title, row.content]);

            const rows = await readUntitled();
            const vectors = await this.embedChunks(rows.map(row => ({
                title: this.rowToParentMeta(row.metadata).title, text: row.content,
            })));
            const byKey = new Map(rows.map((row, index) => [vectorKey(row), vectors[index].vector]));
            // Other processes cannot save while the lock is held, so embed outside
            // it and write only rows that nobody edited or deleted meanwhile.
            await this.withWriteLock(async () => {
                const documents = (await readUntitled()).flatMap(row => {
                    const vector = byKey.get(vectorKey(row));
                    return vector ? [{
                        id: row.id, content: row.content, relativePath: row.relativePath, vector,
                        startLine: row.startLine, endLine: row.endLine, fileExtension: TITLED_VECTOR, metadata: row.metadata,
                    }] : [];
                });
                if (documents.length) await this.db.upsertHybrid!(this.collectionName, documents);
            });
            onProgress(Math.min(i + batch.length, parentIds.length));
        }
    }

    private async migrateLegacyUnlocked(onProgress?: (completed: number, total: number) => void) {
        let completed = 0;
        const failures: string[] = [];
        const { parents, untitled } = await this.migrationParents();
        onProgress?.(0, parents.size);
        for (const parentId of parents) {
            if (untitled.has(parentId)) continue;
            throwIfShuttingDown();
            const filter = `relativePath == '${MemoryStore.escapeLiteral(parentId)}'`;
            const rows = await this.queryBanks(filter, ['id', 'content', 'startLine', 'endLine', 'fileExtension']);
            // Main first, then old indexes in configured order: the same parent
            // can span multiple banks after a destination commit/source-delete failure.
            const [source] = await this.db.query(rows[0].bank, filter, ['metadata'], 1);
            const metadata = this.parseMetadata(source.metadata);
            const existingIds = new Set<string>(rows.filter(r => r.bank === this.collectionName).map(r => r.id));
            const { documents, errors } = await this.restoreMediaRows(parentId, metadata, existingIds);
            const missing = new Map<string, Record<string, any>>();
            for (const row of rows) {
                const pending = row.bank === this.collectionName
                    ? row.fileExtension !== TITLED_VECTOR
                    : !existingIds.has(row.id) && !missing.has(row.id);
                if (pending && !row.id.startsWith(`${parentId}::att::`)) {
                    missing.set(row.id, row);
                }
            }
            if (!existingIds.size && !missing.size && !documents.length && !errors.length) {
                // A legacy parent consisting only of unsupported media still needs a row.
                const id = MemoryStore.chunkRowId(parentId, 0);
                missing.set(id, { id, content: metadata.title, startLine: 0, endLine: 1 });
            }
            const chunks = [...missing.values()];
            const vectors = await this.embedChunks(chunks.map(r => ({ title: this.rowToParentMeta(metadata).title, text: r.content })));
            for (const [i, row] of chunks.entries()) {
                documents.push({
                    id: row.id, content: row.content, relativePath: parentId, vector: vectors[i].vector,
                    startLine: row.startLine, endLine: row.endLine, fileExtension: TITLED_VECTOR, metadata,
                });
            }
            if (documents.length) {
                await this.ensureCollection();
                await this.db.upsertHybrid!(this.collectionName, documents);
            }
            if (errors.length) {
                failures.push(...errors);
                continue; // Keep every source row. Other recoverable parents can still finish.
            }
            for (const bank of this.legacyCollectionNames) {
                const ids = rows.filter(r => r.bank === bank).map(r => r.id);
                if (ids.length) await this.db.delete(bank, ids, filter);
            }
            onProgress?.(++completed, parents.size);
        }
        return { untitled, completed, total: parents.size, failures };
    }

    private missingMediaIndices(parentId: string, stored: StoredAttachment[], existingIds: Set<string>): number[] {
        return stored.flatMap((att, i) =>
            this.embedsAttachment(att) && !existingIds.has(MemoryStore.attachmentRowId(parentId, i)) ? [i] : []);
    }

    private async restoreMediaRows(parentId: string, metadata: Record<string, any>, existingIds: Set<string>) {
        const { attachments } = this.rowToParentMeta(metadata);
        const vectors = new Map<number, EmbeddingVector>();
        const errors: string[] = [];
        for (const index of this.missingMediaIndices(parentId, attachments, existingIds)) {
            const att = attachments[index];
            try {
                const bytes = await this.readStoredBytes(att);
                const [vector] = await this.embedMedia([{ mimeType: att.mimeType, bytes }], 'document');
                if (!vector) throw new Error('embedding returned no vector');
                vectors.set(index, vector);
            } catch (error) {
                errors.push(`${parentId} attachment ${att.id}: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        return { documents: this.buildAttachmentRows(parentId, attachments, vectors, metadata), errors };
    }

    /** A strict local backup; serialize with writers so an edit cannot replace a blob mid-record. */
    async exportJsonl(output: JsonlExportOutput): Promise<void> {
        if (!this.db.withMemoryWriteLock) throw new Error('Backup requires cross-process write locking');
        await this.db.withMemoryWriteLock(() => writeJsonlBackup(this.db, this.banks, this.blobStore, output), 'read-only-backup');
    }

    /** Export all memories as portable records (sorted by updatedAt desc). */
    async exportAll(): Promise<MemoryExportRecord[]> {
        const summaries = await this.list();
        const records: MemoryExportRecord[] = [];
        for (const summary of summaries) {
            const meta = await this.loadParentMeta(summary.id);
            if (!meta) continue;
            const attachments = await this.exportAttachments(meta.attachments);
            records.push({
                id: summary.id,
                title: meta.title,
                content: meta.fullContent,
                createdAt: meta.createdAt,
                updatedAt: meta.updatedAt,
                ...(attachments.length > 0 && { attachments }),
            });
        }
        return records;
    }

    /**
     * Import memories from portable records. Upsert by id (default merge
     * policy, §7.5): an existing id is replaced; a new id is inserted.
     * Re-embeds content and image/audio/video attachments via the configured
     * embedding. Attachments the store no longer embeds (e.g. PDFs exported by
     * earlier Gemini releases) are kept as blobs, unsearchable.
     * Per-record fault-tolerant: a record that throws is collected into
     * `errors` and the loop continues, so one bad record can't abort a large
     * restore midway.
     */
    async importRecords(records: MemoryExportRecord[]): Promise<ImportRecordsResult> {
        return this.withWriteLock(() => this.importRecordsUnlocked(records));
    }

    private async importRecordsUnlocked(records: MemoryExportRecord[]): Promise<ImportRecordsResult> {
        let imported = 0;
        const errors: ImportRecordError[] = [];
        for (let index = 0; index < records.length; index++) {
            const record = records[index];
            const content = record.content ?? '';
            const attachmentsInput: MemoryAttachmentInput[] = Array.isArray(record.attachments)
                ? record.attachments.map((a) => ({
                    ...(typeof a.id === 'string' && a.id.trim().length > 0 && { id: a.id.trim() }),
                    mimeType: a.mimeType,
                    data: a.data,
                    ...(a.caption && { caption: a.caption }),
                }))
                : [];
            if (content.trim().length === 0 && attachmentsInput.length === 0) continue;

            try {
                const id = record.id || MemoryStore.newId();
                const createdAt = Number(record.createdAt) || Date.now();
                const updatedAt = Number(record.updatedAt) || createdAt;
                await this.writeMemory(id, content, record.title, attachmentsInput, createdAt, updatedAt,
                    { preserveMedia: true });
                imported += 1;
            } catch (error) {
                errors.push({
                    index,
                    ...(record.id && { id: record.id }),
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
        return { imported, failed: errors.length, errors };
    }

    private async readStoredBytes(att: StoredAttachment): Promise<Buffer> {
        const bytes = await this.blobStore.get(att.blobRef);
        if (!bytes.length || (att.byteLength > 0 && bytes.length !== att.byteLength)) {
            throw new Error(`Incomplete attachment ${att.id}: expected ${att.byteLength} bytes, found ${bytes.length}`);
        }
        return bytes;
    }

    /** Read stored attachments back into base64 inputs (for update preserve). */
    private async attachmentsToInput(stored: StoredAttachment[]): Promise<MemoryAttachmentInput[]> {
        const out: MemoryAttachmentInput[] = [];
        for (const att of stored) {
            const bytes = await this.readStoredBytes(att);
            out.push({
                id: att.id,
                mimeType: att.mimeType,
                data: bytes.toString('base64'),
                ...(att.caption && { caption: att.caption }),
            });
        }
        return out;
    }

    /** Read stored attachments back into portable export records (base64). */
    private async exportAttachments(stored: StoredAttachment[]): Promise<MemoryExportAttachment[]> {
        const out: MemoryExportAttachment[] = [];
        for (const att of stored) {
            try {
                const bytes = await this.blobStore.get(att.blobRef);
                out.push({
                    id: att.id,
                    mimeType: att.mimeType,
                    data: bytes.toString('base64'),
                    ...(att.caption && { caption: att.caption }),
                });
            } catch {
                // Skip an attachment whose blob is missing.
            }
        }
        return out;
    }

    private async deleteChunkRows(parentId: string): Promise<void> {
        const filter = `relativePath == '${MemoryStore.escapeLiteral(parentId)}'`;
        const rows = await this.queryBanks(filter, ['id']);
        for (const bank of this.banks) {
            const ids = rows.filter(row => row.bank === bank).map(row => row.id as string);
            if (ids.length) await this.db.delete(bank, ids, filter);
        }
    }

    private parseMetadata(raw: unknown): Record<string, any> {
        if (raw && typeof raw === 'object') return raw as Record<string, any>;
        if (typeof raw === 'string') {
            try {
                return JSON.parse(raw || '{}');
            } catch {
                return {};
            }
        }
        return {};
    }

    /** List preview: text excerpt, or an attachment badge for attachment-only memories. */
    private previewFor(meta: ParentMeta): string {
        const text = this.makePreview(meta.fullContent);
        if (text.length > 0) return text;
        if (meta.attachments.length > 0) return MemoryStore.attachmentBadge(meta.attachments);
        return text;
    }

    private static attachmentBadge(attachments: StoredAttachment[]): string {
        const counts = new Map<AttachmentKind, number>();
        for (const att of attachments) {
            counts.set(att.kind, (counts.get(att.kind) ?? 0) + 1);
        }
        const parts = Array.from(counts.entries()).map(([kind, n]) => `${n} ${kind}${n > 1 ? 's' : ''}`);
        return `📎 ${parts.join(', ')}`;
    }

    private makePreview(content: string, length = DEFAULT_PREVIEW_LENGTH): string {
        const collapsed = (content ?? '').replace(/\s+/g, ' ').trim();
        if (collapsed.length <= length) return collapsed;
        return collapsed.slice(0, length).trimEnd() + '…';
    }
}

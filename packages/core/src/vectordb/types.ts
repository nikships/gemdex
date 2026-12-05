// Interface definitions
export interface VectorDocument {
    id: string;
    vector: number[];
    content: string;
    relativePath: string;
    startLine: number;
    endLine: number;
    fileExtension: string;
    metadata: Record<string, any>;
}

export interface SearchOptions {
    topK?: number;
    filter?: Record<string, any>;
    threshold?: number;
    filterExpr?: string;
}

// Hybrid search shapes. Each request supplies either a dense vector or a text
// query; the backend (LanceDB) routes by data type — number[] => dense kNN,
// string => BM25/FTS — then fuses with the chosen rerank strategy.
export interface HybridSearchRequest {
    data: number[] | string;
    anns_field: string;
    param: Record<string, any>;
    limit: number;
}

export interface HybridSearchOptions {
    rerank?: RerankStrategy;
    limit?: number;
    filterExpr?: string;
}

export interface RerankStrategy {
    strategy: 'rrf' | 'weighted';
    params?: Record<string, any>;
}

export interface VectorSearchResult {
    document: VectorDocument;
    score: number;
}

/**
 * Per-branch ranks/scores that contributed to a fused hybrid hit.
 * All fields are optional so dense-only or FTS-only paths render cleanly
 * (callers should treat `undefined` as "this branch did not surface this hit").
 */
export interface HybridSubScores {
    /** 1-based position in the dense ANN ranking, if dense surfaced this hit. */
    denseRank?: number;
    /** Raw LanceDB `_distance` for the dense hit (smaller = closer). */
    denseDistance?: number;
    /** 1-based position in the FTS (BM25) ranking, if FTS surfaced this hit. */
    ftsRank?: number;
    /** Raw LanceDB FTS `_score` (BM25, larger = better) when available. */
    ftsScore?: number;
}

export interface HybridSearchResult {
    document: VectorDocument;
    /** Fused score from the configured rerank strategy (RRF by default). */
    score: number;
    /** Optional per-branch debug breakdown — present when hybrid search ran. */
    subScores?: HybridSubScores;
}

export interface VectorDatabase {
    /**
     * Create collection
     * @param collectionName Collection name
     * @param dimension Vector dimension
     * @param description Collection description
     */
    createCollection(collectionName: string, dimension: number, description?: string): Promise<void>;

    /**
     * Create collection with hybrid search support
     * @param collectionName Collection name
     * @param dimension Dense vector dimension
     * @param description Collection description
     */
    createHybridCollection(collectionName: string, dimension: number, description?: string): Promise<void>;

    /**
     * Drop collection
     * @param collectionName Collection name
     */
    dropCollection(collectionName: string): Promise<void>;

    /**
     * Check if collection exists
     * @param collectionName Collection name
     */
    hasCollection(collectionName: string): Promise<boolean>;

    /**
     * List all collections
     */
    listCollections(): Promise<string[]>;

    /**
     * Insert vector documents
     * @param collectionName Collection name
     * @param documents Document array
     */
    insert(collectionName: string, documents: VectorDocument[]): Promise<void>;

    /**
     * Insert hybrid vector documents
     * @param collectionName Collection name
     * @param documents Document array
     */
    insertHybrid(collectionName: string, documents: VectorDocument[]): Promise<void>;

    /** Atomic per-table upsert by (relativePath, id), required for local migration. */
    upsertHybrid?(collectionName: string, documents: VectorDocument[]): Promise<void>;

    /** Cross-process exclusion. Only a read-only backup can release its lock on process exit. */
    withMemoryWriteLock?<T>(operation: () => Promise<T>, purpose?: 'write' | 'read-only-backup'): Promise<T>;

    /**
     * Search similar vectors
     * @param collectionName Collection name
     * @param queryVector Query vector
     * @param options Search options
     */
    search(collectionName: string, queryVector: number[], options?: SearchOptions): Promise<VectorSearchResult[]>;

    /**
     * Hybrid search combining dense vector and full-text (BM25) signals.
     * @param collectionName Collection name
     * @param searchRequests Array of search requests (one dense, one text)
     * @param options Hybrid search options including reranking
     */
    hybridSearch(collectionName: string, searchRequests: HybridSearchRequest[], options?: HybridSearchOptions): Promise<HybridSearchResult[]>;

    /**
     * Delete documents
     * @param collectionName Collection name
     * @param ids Document ID array
     * @param filter Optional additional scope (e.g. the parent that owns these rows)
     */
    delete(collectionName: string, ids: string[], filter?: string): Promise<void>;

    /**
     * Query documents with filter conditions
     * @param collectionName Collection name
     * @param filter Filter expression (SQL-style, e.g. `relativePath == "src/x.ts"`)
     * @param outputFields Fields to return
     * @param limit Maximum number of results
     */
    query(collectionName: string, filter: string, outputFields: string[], limit?: number): Promise<Record<string, any>[]>;

    /**
     * Get collection description
     * @param collectionName Collection name
     * @returns Collection description string
     */
    getCollectionDescription(collectionName: string): Promise<string>;

    /**
     * Vestigial: kept on the interface so call sites compile, but always
     * returns true for embedded backends without a per-instance collection
     * cap. Callers should treat a `false` return as "backend exhausted".
     */
    checkCollectionLimit(): Promise<boolean>;

    /**
     * Get the number of entities (rows) in a collection.
     * Returns -1 if the count cannot be determined (query failed, collection missing, etc).
     * Callers should treat -1 as "unknown" and NOT as "empty".
     */
    getCollectionRowCount(collectionName: string): Promise<number>;
}

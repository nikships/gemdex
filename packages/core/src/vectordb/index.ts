// Re-export types and interfaces
export {
    VectorDocument,
    SearchOptions,
    VectorSearchResult,
    VectorDatabase,
    HybridSearchRequest,
    HybridSearchOptions,
    HybridSearchResult,
    HybridSubScores,
    RerankStrategy,
} from './types';

// Implementation class exports
export { LanceDBVectorDatabase, LanceDBConfig, drainMemoryWrites, throwIfShuttingDown } from './lancedb-vectordb';

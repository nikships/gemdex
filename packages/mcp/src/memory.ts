import {
    FileBlobStore,
    LanceDBVectorDatabase,
    LEGACY_BGE_M3_COLLECTION,
    LEGACY_GEMINI_COLLECTION,
    LEGACY_MLX_EMBEDDINGGEMMA2_COLLECTION,
    LOCAL_ATTACHMENT_LIMITS,
    LOCAL_SUPPORTED_MIME_TYPES,
    LocalMemoryBackend,
    LiteRtEmbedding,
    getLiteRtStatus,
} from "gemdex-core";
import { join } from "node:path";
import { GemdexConfig } from "./config.js";

export const INSTALL_HINT = 'Local model is not installed. Run npx gemdex-mcp install on an Apple Silicon Mac (macOS 27+).';

const UNSUPPORTED_LOCAL_AUDIO = new Set([
    'audio/mp4',
    'audio/x-m4a',
    'audio/aac',
    'audio/aiff',
    'audio/x-aiff',
]);

const LITERT_ATTACHMENT_LIMITS = {
    ...LOCAL_ATTACHMENT_LIMITS,
    maxVideo: 0,
    mimeTypes: LOCAL_SUPPORTED_MIME_TYPES.filter(
        (mime) => !mime.startsWith('video/') && !UNSUPPORTED_LOCAL_AUDIO.has(mime),
    ),
};

/**
 * Build the local MemoryBackend over the shared embedded LanceDB store
 * (~/.gemdex/lance by default). Memories written by earlier MLX, BGE-M3, or
 * Gemini releases stay readable through the legacy collections until
 * `gemdex migrate` re-embeds them on the Apple Neural Engine.
 */
export function createMemoryBackend(config: GemdexConfig, localHomeDir?: string): LocalMemoryBackend {
    if (!getLiteRtStatus(localHomeDir).installed) {
        throw new Error(INSTALL_HINT);
    }
    const vectorDatabase = new LanceDBVectorDatabase({ uri: config.lancedbPath ?? (localHomeDir && join(localHomeDir, 'lance')) });
    return new LocalMemoryBackend({
        embedding: new LiteRtEmbedding({ homeDir: localHomeDir }),
        vectorDatabase,
        blobStore: new FileBlobStore(localHomeDir && join(localHomeDir, 'blobs')),
        attachmentLimits: LITERT_ATTACHMENT_LIMITS,
        legacyCollectionNames: [LEGACY_MLX_EMBEDDINGGEMMA2_COLLECTION, LEGACY_BGE_M3_COLLECTION, LEGACY_GEMINI_COLLECTION],
    });
}

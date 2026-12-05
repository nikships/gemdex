import {
    FileBlobStore,
    LanceDBVectorDatabase,
    LEGACY_BGE_M3_COLLECTION,
    LEGACY_GEMINI_COLLECTION,
    LocalMemoryBackend,
    MlxEmbedding,
    getMlxStatus,
} from "gemdex-core";
import { join } from "node:path";
import { GemdexConfig } from "./config.js";

export const INSTALL_HINT = 'Local model is not installed. Run npx gemdex-mcp install on an Apple Silicon Mac.';

/**
 * Build the local MemoryBackend over the shared embedded LanceDB store
 * (~/.gemdex/lance by default). Both the MCP server and the `gemdex serve`
 * sidecar use this so a memory saved by the agent shows up in the app and
 * vice-versa. Memories written by earlier BGE-M3 or Gemini-embedded releases
 * stay readable through the legacy collections until `gemdex migrate` moves them.
 */
export function createMemoryBackend(config: GemdexConfig, localHomeDir?: string): LocalMemoryBackend {
    if (!getMlxStatus(localHomeDir).installed) {
        throw new Error(INSTALL_HINT);
    }
    const vectorDatabase = new LanceDBVectorDatabase({ uri: config.lancedbPath ?? (localHomeDir && join(localHomeDir, 'lance')) });
    return new LocalMemoryBackend({
        embedding: new MlxEmbedding({ homeDir: localHomeDir }),
        vectorDatabase,
        blobStore: new FileBlobStore(localHomeDir && join(localHomeDir, 'blobs')),
        legacyCollectionNames: [LEGACY_BGE_M3_COLLECTION, LEGACY_GEMINI_COLLECTION],
    });
}

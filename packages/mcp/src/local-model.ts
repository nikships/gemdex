import { getMlxStatus, installMlxModel } from 'gemdex-core';
import { ClientConfigStore } from './cli-config.js';
import { createConfig } from './config.js';
import { createMemoryBackend } from './memory.js';

export interface LocalModelStatus {
    installed: boolean;
    model: string;
    status: 'not-installed' | 'installed' | 'installing' | 'migrating' | 'error';
    /** Distinct parents with old-index rows or same-index media vectors; present once installed. */
    legacyMemories?: number;
    /** True only if incompatible old indexes block text search and duplicate scans. */
    requiresReembedding?: boolean;
    message?: string;
    completed?: number;
    total?: number;
}

export function localModelStatus(store = new ClientConfigStore()): LocalModelStatus {
    const runtime = getMlxStatus(store.rootDir);
    return {
        installed: runtime.installed,
        model: runtime.model,
        status: runtime.installed ? 'installed' : 'not-installed',
    };
}

/** {@link localModelStatus} plus the legacy-index count, which needs the store. */
export async function localModelStatusWithLegacy(store = new ClientConfigStore()): Promise<LocalModelStatus> {
    const status = localModelStatus(store);
    if (!status.installed) return status;
    const backend = createMemoryBackend(localConfig(store), store.rootDir);
    return { ...status, ...await backend.getStore().migrationStatus() };
}

function localConfig(store: ClientConfigStore) {
    return createConfig((key) => store.getEnv(key));
}

export async function installLocalModel(store: ClientConfigStore, onProgress: (message: string) => void): Promise<void> {
    await installMlxModel({ homeDir: store.rootDir, onProgress });
}

export async function migrateLegacyMemories(
    store: ClientConfigStore,
    onProgress: (completed: number, total: number) => void,
): Promise<void> {
    if (!getMlxStatus(store.rootDir).installed) throw new Error('Run npx gemdex-mcp install first.');
    const backend = createMemoryBackend(localConfig(store), store.rootDir);
    await backend.migrateLegacy(onProgress);
}

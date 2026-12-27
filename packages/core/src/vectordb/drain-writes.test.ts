import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drainMemoryWrites, LanceDBVectorDatabase } from './lancedb-vectordb';

// Own file: draining permanently refuses writes in this module instance.
it('waits for a slow write to release the lock before exit, and refuses new ones', async () => {
    const uri = mkdtempSync(join(tmpdir(), 'gemdex-drain-'));
    try {
        const db = new LanceDBVectorDatabase({ uri });
        let finish = () => {};
        const write = db.withMemoryWriteLock(() => new Promise<void>(resolve => { finish = resolve; }));
        await new Promise(resolve => setImmediate(resolve));
        const queued = db.withMemoryWriteLock(async () => {});
        const drained = jest.fn();
        const drain = drainMemoryWrites().then(drained);
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(drained).not.toHaveBeenCalled();
        expect(readdirSync(uri)).toEqual(['.gemdex-memory-write.lock']);

        finish();
        await Promise.all([write, drain]);
        expect(readdirSync(uri)).toEqual([]);
        await expect(queued).rejects.toThrow('shutting down');
    } finally {
        rmSync(uri, { recursive: true, force: true });
    }
});

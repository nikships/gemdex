import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LITERT_DIMENSION, LiteRtProcess } from './litert-process';

function createFakeWorker(script: string): { dir: string; bin: string } {
    const dir = mkdtempSync(join(tmpdir(), 'gemdex-litert-proc-'));
    const bin = join(dir, 'fake-worker.js');
    writeFileSync(bin, script, { mode: 0o700 });
    chmodSync(bin, 0o700);
    return { dir, bin };
}

describe('LiteRtProcess', () => {
    it('sends JSONL batches and validates normalized 768d vectors', async () => {
        const unit = Array.from({ length: LITERT_DIMENSION }, (_, i) => (i === 0 ? 1 : 0));
        const { dir, bin } = createFakeWorker(`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const unit = ${JSON.stringify(unit)};
rl.on('line', (line) => {
    const req = JSON.parse(line);
    process.stdout.write(JSON.stringify({ id: req.id, vectors: req.inputs.map(() => unit) }) + '\\n');
});
`);
        const proc = new LiteRtProcess(process.execPath, [bin]);
        try {
            const vectors = await proc.request([{ text: 'hello' }, { text: 'world' }], 'query');
            expect(vectors).toHaveLength(2);
            expect(vectors[0]).toHaveLength(LITERT_DIMENSION);
            expect(vectors[0][0]).toBe(1);
        } finally {
            proc.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('rejects unnormalized or wrong-dimension vectors', async () => {
        const { dir, bin } = createFakeWorker(`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
    const req = JSON.parse(line);
    process.stdout.write(JSON.stringify({ id: req.id, vectors: [[1, 2, 3]] }) + '\\n');
});
`);
        const proc = new LiteRtProcess(process.execPath, [bin]);
        try {
            await expect(proc.request([{ text: 'bad' }], 'document')).rejects.toThrow(/Invalid LiteRT worker vectors/);
        } finally {
            proc.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

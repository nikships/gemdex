import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { documentTitle, Embedding, EmbeddingContent, EmbeddingDocument, EmbeddingVector } from './base-embedding';
import { assertLiteRtPlatform, getLiteRtStatus, liteRtPython, liteRtWorkerArgs } from './litert-install';
import { LITERT_DIMENSION, LiteRtEmbeddingKind, LiteRtInput, LiteRtProcess } from './litert-process';

const MEDIA_EXTENSIONS: Record<string, string> = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
    'audio/mp3': '.mp3', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav',
    'audio/flac': '.flac', 'audio/x-flac': '.flac',
};

/**
 * Offline EmbeddingGemma 2 embeddings on the Apple Neural Engine via LiteRT-LM + Core AI.
 * 768-dimensional normalized vectors. Construction and status never install or spawn.
 */
export class LiteRtEmbedding extends Embedding {
    protected maxTokens = 8192;
    private worker?: LiteRtProcess;
    private tail: Promise<void> = Promise.resolve();
    private queued = 0;
    private generation = 0;

    constructor(private options: { homeDir?: string } = {}) { super(); }
    getDimension(): number { return LITERT_DIMENSION; }
    getProvider(): string { return 'litert-coreai'; }
    isMultimodal(): boolean { return true; }
    async detectDimension(): Promise<number> { await this.embed('dimension check'); return LITERT_DIMENSION; }
    async embed(text: string): Promise<EmbeddingVector> { return (await this.embedBatch([text]))[0]; }
    async embedBatch(texts: string[]): Promise<EmbeddingVector[]> { return this.run(texts.map(text => ({ text })), 'document'); }
    async embedDocuments(documents: EmbeddingDocument[]): Promise<EmbeddingVector[]> {
        return this.run(documents.map(({ title, text }) => ({ text, title: documentTitle(title) })), 'document');
    }
    async embedQuery(text: string): Promise<EmbeddingVector> { return (await this.run([{ text }], 'query'))[0]; }
    async embedContentBatch(contents: EmbeddingContent[]): Promise<EmbeddingVector[]> { return this.runContents(contents, 'document'); }
    async embedQueryContentBatch(contents: EmbeddingContent[]): Promise<EmbeddingVector[]> { return this.runContents(contents, 'query'); }

    private async runContents(contents: EmbeddingContent[], kind: LiteRtEmbeddingKind): Promise<EmbeddingVector[]> {
        if (contents.every(content => typeof content === 'string')) {
            return this.run((contents as string[]).map(text => ({ text })), kind);
        }
        const directory = await mkdtemp(join(tmpdir(), 'gemdex-litert-'));
        try {
            const inputs: LiteRtInput[] = [];
            for (const [index, content] of contents.entries()) {
                if (typeof content === 'string') { inputs.push({ text: content }); continue; }
                const mimeType = content.inlineData.mimeType.toLowerCase();
                const path = join(directory, `${index}${MEDIA_EXTENSIONS[mimeType] ?? ''}`);
                await writeFile(path, Buffer.from(content.inlineData.data, 'base64'), { mode: 0o600 });
                inputs.push({ path, mimeType });
            }
            return await this.run(inputs, kind);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    }

    private async run(inputs: LiteRtInput[], kind: LiteRtEmbeddingKind): Promise<EmbeddingVector[]> {
        if (inputs.length === 0) return [];
        if (this.queued >= 32) throw new Error('LiteRT embedding queue is full; retry after pending requests finish');
        if (inputs.length > 256) throw new Error('LiteRT embedding batch exceeds 256 inputs; split the batch');
        const textBytes = inputs.reduce((bytes, input) => bytes + ('text' in input ? Buffer.byteLength(input.text) : 0), 0);
        if (textBytes > 1024 * 1024) throw new Error('LiteRT embedding batch exceeds 1 MiB; split the batch');
        this.queued++;
        const generation = this.generation;
        const previous = this.tail;
        let release!: () => void;
        this.tail = new Promise(resolve => { release = resolve; });
        await previous;
        try {
            if (generation !== this.generation) throw new Error('LiteRT embedding closed');
            assertLiteRtPlatform();
            const status = getLiteRtStatus(this.options.homeDir);
            if (!status.installed) throw new Error('LiteRT Core AI model is not installed. Run npx gemdex-mcp install first.');
            this.worker ??= new LiteRtProcess(liteRtPython(status.path), liteRtWorkerArgs(status.path));
            const results: EmbeddingVector[] = [];
            for (let i = 0; i < inputs.length; i += 32) {
                if (generation !== this.generation) throw new Error('LiteRT embedding closed');
                const vectors = await this.worker.request(inputs.slice(i, i + 32), kind);
                results.push(...vectors.map(vector => ({ vector, dimension: LITERT_DIMENSION })));
            }
            return results;
        } finally { this.queued--; release(); }
    }

    close(): void { this.generation++; this.worker?.close(); this.worker = undefined; }
}

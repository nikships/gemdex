import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';

export const LITERT_DIMENSION = 768;

/** Retrieval prompt selector: queries and stored documents use distinct EmbeddingGemma 2 prefixes. */
export type LiteRtEmbeddingKind = 'query' | 'document';

/** One worker input: text (with its title when stored), or a media file path. */
export type LiteRtInput = { text: string; title?: string } | { path: string; mimeType: string };

/** Persistent LiteRT-LM Apple Neural Engine worker over stdin/stdout JSONL. */
export class LiteRtProcess {
    private child?: ChildProcessWithoutNullStreams;
    private pending?: { id: number; count: number; resolve: (vectors: number[][]) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };
    private sequence = 0;
    private output = '';
    private idle?: NodeJS.Timeout;
    private readonly onExit = () => this.close();

    // Release worker RAM after 30s idle while staying warm for back-to-back/batched calls.
    constructor(
        private command: string,
        private args: string[],
        private timeoutMs = 180_000,
        private idleTimeoutMs = 30_000,
    ) {}

    request(inputs: LiteRtInput[], kind: LiteRtEmbeddingKind): Promise<number[][]> {
        if (this.pending) return Promise.reject(new Error('LiteRT worker is busy; await the previous embedding request'));
        if (inputs.length < 1 || inputs.length > 32) return Promise.reject(new Error('LiteRT batch must contain 1–32 inputs'));
        const id = ++this.sequence;
        const frame = JSON.stringify({ id, kind, inputs }) + '\n';
        if (Buffer.byteLength(frame) > 1024 * 1024) return Promise.reject(new Error('LiteRT request exceeds 1 MiB'));
        clearTimeout(this.idle);
        if (!this.child) {
            const child = spawn(this.command, this.args, {
                stdio: ['pipe', 'pipe', 'pipe'],
                env: { ...process.env, PYTHONNOUSERSITE: '1' },
            });
            this.child = child;
            process.once('exit', this.onExit);
            child.stderr.on('data', () => { /* drain C++ LiteRT/CoreAI logs */ });
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (chunk: string) => {
                if (this.child !== child) return;
                this.output += chunk;
                if (Buffer.byteLength(this.output) > 2 * 1024 * 1024) return this.fail(new Error('LiteRT worker response exceeds 2 MiB'));
                const end = this.output.indexOf('\n');
                if (end === -1) return;
                const line = this.output.slice(0, end);
                this.output = this.output.slice(end + 1);
                try {
                    const response = JSON.parse(line);
                    const pending = this.pending;
                    if (!pending || response.id !== pending.id || this.output.length) throw new Error('Invalid LiteRT worker response id/framing');
                    if (typeof response.error === 'string') throw new Error(`LiteRT embedding failed: ${response.error.slice(0, 500)}`);
                    if (!Array.isArray(response.vectors) || response.vectors.length !== pending.count ||
                        !response.vectors.every((v: unknown) => Array.isArray(v) && v.length === LITERT_DIMENSION && v.every(x => typeof x === 'number' && Number.isFinite(x)) && Math.abs(Math.hypot(...v) - 1) < 0.01)) {
                        throw new Error(`Invalid LiteRT worker vectors (expected normalized ${LITERT_DIMENSION}-dimensional vectors)`);
                    }
                    clearTimeout(pending.timer);
                    this.pending = undefined;
                    pending.resolve(response.vectors);
                    this.idle = setTimeout(() => this.close(), this.idleTimeoutMs);
                    this.idle.unref();
                    this.setReferenced(false);
                } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
            });
            child.on('error', error => { if (this.child === child) this.fail(error); });
            child.stdin.on('error', error => { if (this.child === child) this.fail(error); });
            child.on('exit', code => { if (this.child === child) this.fail(new Error(`LiteRT worker exited (${code}); rerun npx gemdex-mcp install to repair the runtime`)); });
        }
        this.setReferenced(true);
        return new Promise((resolve, reject) => {
            this.pending = { id, count: inputs.length, resolve, reject, timer: setTimeout(() => this.fail(new Error('LiteRT worker timed out')), this.timeoutMs) };
            this.child!.stdin.write(frame);
        });
    }

    private setReferenced(referenced: boolean): void {
        const method = referenced ? 'ref' : 'unref';
        this.child?.[method]();
        for (const stream of this.child?.stdio ?? []) {
            const pipe = stream as { ref?: () => void; unref?: () => void } | null;
            pipe?.[method]?.();
        }
    }

    private fail(error: Error): void {
        const pending = this.pending;
        this.pending = undefined;
        if (pending) { clearTimeout(pending.timer); pending.reject(error); }
        this.close();
    }

    close(): void {
        clearTimeout(this.idle);
        process.removeListener('exit', this.onExit);
        const child = this.child;
        this.child = undefined;
        this.output = '';
        if (child) { child.stdin.destroy(); child.kill('SIGKILL'); }
        if (this.pending) this.fail(new Error('LiteRT worker closed'));
    }
}

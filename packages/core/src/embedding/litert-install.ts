import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, release } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LITERT_WORKER } from './litert-worker';
import { LITERT_DIMENSION, LiteRtProcess } from './litert-process';

const exec = promisify(execFile);

export const LITERT_MODEL = 'litert-community/embeddinggemma-2-740m-litert-lm';
export const LITERT_REVISION = '8e39b14c46793eb93dbcda2aa21c6c7bf9779689';
export const LITERT_MODEL_FILE = 'embeddinggemma-2-740m_coreai.litertlm';
export const LITERT_MODEL_SHA256 = '8de99434743050c930be7ed9539f4bfc10720dd5da5aba7cf144f3ecc3a7bf4a';
export const LITERT_MODEL_URL = `https://huggingface.co/${LITERT_MODEL}/resolve/${LITERT_REVISION}/${LITERT_MODEL_FILE}`;
export const LITERT_PACKAGES = [
    'litert-lm-nightly==0.21.0.dev20261217',
    'ai-edge-litert-sdk-apple-coreai-nightly==2.5.0.dev20261216',
] as const;
export const LITERT_INSTALL_ID = createHash('sha256')
    .update(JSON.stringify([LITERT_MODEL, LITERT_REVISION, LITERT_MODEL_FILE, LITERT_MODEL_SHA256, LITERT_PACKAGES]))
    .digest('hex')
    .slice(0, 16);
/** Same model and packages, from releases whose install id also hashed the worker source. */
const COMPATIBLE_INSTALL_IDS = ['7313f8e0b84757f5'];

export function liteRtRoot(homeDir = join(homedir(), '.gemdex')): string {
    return join(homeDir, 'litert');
}

export function liteRtPython(root: string): string {
    return join(root, 'venv', 'bin', 'python');
}

export function liteRtModelPath(root: string): string {
    return join(root, 'model', LITERT_MODEL_FILE);
}

export function liteRtCacheDir(root: string): string {
    return join(root, 'cache');
}

export function liteRtWorkerArgs(root: string): string[] {
    // Without -I, `-c` would import modules from the caller's working directory.
    return ['-I', '-B', '-u', '-c', LITERT_WORKER, liteRtModelPath(root), liteRtCacheDir(root)];
}

export function assertLiteRtPlatform(): void {
    const darwinMajor = Number(release().split('.')[0]);
    if (process.platform !== 'darwin' || process.arch !== 'arm64' || darwinMajor < 27) {
        throw new Error('Local Apple Neural Engine (Core AI) embeddings require native Apple Silicon Node.js on macOS 27 or newer.');
    }
}

export function getLiteRtStatus(homeDir?: string): { installed: boolean; model: string; dimension: number; path: string } {
    const path = liteRtRoot(homeDir);
    let installed = false;
    try {
        const id = readFileSync(join(path, 'installed'), 'utf8');
        installed = id === LITERT_INSTALL_ID || COMPATIBLE_INSTALL_IDS.includes(id);
    } catch { /* not installed */ }
    return { installed, model: LITERT_MODEL, dimension: LITERT_DIMENSION, path };
}

function findUv(): string {
    const candidates = [
        process.env.GEMDEX_UV_PATH,
        join(homedir(), '.local', 'bin', 'uv'),
        '/opt/homebrew/bin/uv',
        '/usr/local/bin/uv',
    ].filter((p): p is string => Boolean(p));
    for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
    }
    return 'uv';
}

async function digest(path: string): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
}

async function downloadModel(url: string, destination: string, expectedSha256: string, stallMs = 120_000): Promise<void> {
    if (existsSync(destination)) {
        try { if (await digest(destination) === expectedSha256) return; } catch { /* re-download */ }
    }
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    const partial = destination + '.part';
    const controller = new AbortController();
    let stall: NodeJS.Timeout | undefined;
    const arm = () => {
        clearTimeout(stall);
        stall = setTimeout(() => controller.abort(new Error(`LiteRT model download stalled for ${stallMs / 1000}s`)), stallMs);
    };
    try {
        arm();
        try {
            const response = await fetch(url, { signal: controller.signal });
            if (!response.ok || !response.body) throw new Error(`LiteRT model download failed (${response.status})`);
            await pipeline(
                Readable.fromWeb(response.body as import('node:stream/web').ReadableStream),
                async function* (source: AsyncIterable<Buffer>) { for await (const chunk of source) { arm(); yield chunk; } },
                createWriteStream(partial, { mode: 0o600 }),
                { signal: controller.signal },
            );
        } catch (error) {
            throw controller.signal.aborted ? controller.signal.reason : error;
        }
        clearTimeout(stall);
        if (await digest(partial) !== expectedSha256) {
            throw new Error(`LiteRT model integrity check failed: ${LITERT_MODEL_FILE}`);
        }
        await rename(partial, destination);
    } finally {
        clearTimeout(stall);
        await rm(partial, { force: true });
    }
}

async function acquireLock(path: string): Promise<() => Promise<void>> {
    const token = `${process.pid}:${randomUUID()}`;
    try { await writeFile(path, token, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const owner = await readFile(path, 'utf8');
        const pid = Number(owner.split(':')[0]);
        let live = true;
        if (Number.isInteger(pid) && pid > 0) {
            try { process.kill(pid, 0); } catch (e) { live = (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
        } else { live = Date.now() - (await stat(path)).mtimeMs < 60_000; }
        if (live) throw new Error('A LiteRT Core AI install is already in progress. Wait for it to finish and retry.');
        await rm(path, { force: true });
        await writeFile(path, token, { flag: 'wx', mode: 0o600 });
    }
    return async () => { try { if (await readFile(path, 'utf8') === token) await rm(path); } catch { /* ignore */ } };
}

export async function installLiteRtModel(options: { homeDir?: string; onProgress?: (message: string) => void } = {}): Promise<void> {
    assertLiteRtPlatform();
    const root = liteRtRoot(options.homeDir);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const unlock = await acquireLock(join(root, 'install.lock'));
    try {
        if (
            getLiteRtStatus(options.homeDir).installed
            && existsSync(liteRtPython(root))
            && existsSync(liteRtModelPath(root))
            && await digest(liteRtModelPath(root)) === LITERT_MODEL_SHA256
        ) {
            options.onProgress?.('LiteRT Core AI ANE model already installed');
            return;
        }
        const uv = findUv();
        const venvDir = join(root, 'venv');
        const python = liteRtPython(root);
        const modelPath = liteRtModelPath(root);
        const cacheDir = liteRtCacheDir(root);
        await mkdir(cacheDir, { recursive: true, mode: 0o700 });

        options.onProgress?.('Creating uv Python environment for LiteRT-LM');
        await exec(uv, ['venv', '--python', '3.12', venvDir, '--clear'], { timeout: 120_000 });

        options.onProgress?.('Installing litert-lm-nightly and Apple Core AI SDK');
        await exec(
            uv,
            ['pip', 'install', '--python', python, '--prerelease=allow', ...LITERT_PACKAGES],
            { timeout: 300_000, maxBuffer: 16 * 1024 * 1024 },
        );

        options.onProgress?.(`Downloading ${LITERT_MODEL_FILE} (~468 MB)`);
        await downloadModel(LITERT_MODEL_URL, modelPath, LITERT_MODEL_SHA256);

        options.onProgress?.('Specializing model for Apple Neural Engine and running smoke test');
        const worker = new LiteRtProcess(python, liteRtWorkerArgs(root), 300_000);
        try {
            await worker.request([{ text: 'Gemdex Core AI Apple Neural Engine check' }], 'document');
        } finally {
            worker.close();
        }

        await writeFile(join(root, 'installed'), LITERT_INSTALL_ID, { mode: 0o600 });
        options.onProgress?.('LiteRT Core AI ANE model installed and verified');
    } finally {
        await unlock();
    }
}

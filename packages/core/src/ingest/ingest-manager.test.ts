import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MemoryBackend } from '../memory/backend';
import type { MemoryExportRecord } from '../memory/types';
import { IngestLedgerStore } from './ingest-ledger';
import { ACTIVE_SESSION_WINDOW_MS } from './session-scanner';
import * as transcriptParser from './transcript-parser';
import { MIN_SESSION_CHARS } from './transcript-parser';
import { IngestManager, SCAN_CACHE_FILE, SCAN_CACHE_VERSION } from './ingest-manager';
import type { Digester } from './digester';

const FILLER = 'x'.repeat(MIN_SESSION_CHARS);

let dir: string;
let ledger: IngestLedgerStore;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemdex-manager-'));
    ledger = new IngestLedgerStore({ rootDir: path.join(dir, '.gemdex') });
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

function writeSession(name: string, sessionId: string): string {
    const filePath = path.join(dir, 'sessions', name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, [
        JSON.stringify({
            type: 'user',
            sessionId,
            cwd: '/repo',
            timestamp: '2026-01-01T00:00:00.000Z',
            message: { role: 'user', content: `task ${FILLER}` },
        }),
        JSON.stringify({
            type: 'assistant',
            sessionId,
            timestamp: '2026-01-01T00:05:00.000Z',
            message: { role: 'assistant', content: 'done' },
        }),
    ].join('\n'), 'utf8');
    const old = (Date.now() - ACTIVE_SESSION_WINDOW_MS - 60_000) / 1000;
    fs.utimesSync(filePath, old, old);
    return filePath;
}

function writeTrivialSession(name: string): string {
    const filePath = path.join(dir, 'sessions', name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({
        type: 'session_start',
        id: path.basename(name, '.jsonl'),
        title: 'New Session',
        cwd: '/repo',
    }), 'utf8');
    const old = (Date.now() - ACTIVE_SESSION_WINDOW_MS - 60_000) / 1000;
    fs.utimesSync(filePath, old, old);
    return filePath;
}

function fakeBackend(): MemoryBackend & { imported: MemoryExportRecord[] } {
    const imported: MemoryExportRecord[] = [];
    return {
        imported,
        importRecords: jest.fn(async (records: MemoryExportRecord[]) => {
            imported.push(...records);
            return { imported: records.length };
        }),
        save: jest.fn(), recall: jest.fn(), update: jest.fn(),
        updateAttachmentCaptions: jest.fn(), get: jest.fn(), list: jest.fn(),
        delete: jest.fn(), exportAll: jest.fn(), readAttachment: jest.fn(),
    } as unknown as MemoryBackend & { imported: MemoryExportRecord[] };
}

function fakeDigester(overrides: { digest?: jest.Mock } = {}): Digester {
    return {
        model: 'haiku',
        digest: overrides.digest ?? jest.fn(async () => ({
            title: 'Did a task',
            whatWasDone: 'It got done.',
            howToReproduce: ['step'],
            toolsAndServices: [],
            credentialsAndConfig: [],
            gotchas: [],
        })),
    };
}

function manager(digester: Digester): IngestManager {
    return new IngestManager({
        ledger,
        createDigester: () => digester,
    });
}

const folders = () => [{ source: 'claude' as const, path: path.join(dir, 'sessions') }];

describe('IngestManager.scan', () => {
    it('reports buckets and cost estimates', async () => {
        writeSession('a.jsonl', 'a');
        writeSession('b.jsonl', 'b');
        const result = await manager(fakeDigester()).scan(folders());
        expect(result.pendingCount).toBe(2);
        expect(result.buckets.newFiles).toHaveLength(2);
        expect(result.processableFiles).toHaveLength(2);
        expect(result.skippedTrivialFiles).toHaveLength(0);
        expect(result.estimatedInputTokens).toBeGreaterThan(0);
        expect(result.estimates).toEqual([{ model: 'haiku', usd: expect.any(Number) }]);
        expect(result.estimates[0].usd).toBeGreaterThanOrEqual(0);
    });

    it('reports changed sessions without including them in pending totals', async () => {
        const changedPath = writeSession('old.jsonl', 'old');
        const backend = fakeBackend();
        await manager(fakeDigester()).run({ folders: folders() }, backend);

        // Rewrite with different content so the prompt hash differs.
        fs.appendFileSync(changedPath, `\n${JSON.stringify({
            type: 'user',
            sessionId: 'old',
            timestamp: '2026-01-02T00:00:00.000Z',
            message: { role: 'user', content: `more ${FILLER}` },
        })}`, 'utf8');
        const old = (Date.now() - ACTIVE_SESSION_WINDOW_MS - 30_000) / 1000;
        fs.utimesSync(changedPath, old, old);
        writeSession('new.jsonl', 'new');

        const result = await manager(fakeDigester()).scan(folders());
        expect(result.buckets.newFiles).toHaveLength(1);
        expect(result.buckets.changedFiles).toHaveLength(1);
        expect(result.pendingCount).toBe(1);
        expect(result.processableFiles).toHaveLength(1);
        expect(result.estimatedInputTokens).toBeGreaterThan(0);
    });

    it('reconciles mtime churn without content changes back to up to date', async () => {
        const filePath = writeSession('a.jsonl', 'a');
        const backend = fakeBackend();
        await manager(fakeDigester()).run({ folders: folders() }, backend);

        // Touch the file (new mtime, same content) — e.g. a sync/backup tool.
        const old = (Date.now() - ACTIVE_SESSION_WINDOW_MS - 30_000) / 1000;
        fs.utimesSync(filePath, old, old);

        const result = await manager(fakeDigester()).scan(folders());
        expect(result.buckets.changedFiles).toHaveLength(0);
        expect(result.buckets.upToDate.map((file) => file.filePath)).toEqual([filePath]);
        expect(result.pendingCount).toBe(0);
        // The ledger self-heals so the next scan passes the cheap mtime check.
        const entry = ledger.getEntry(filePath);
        expect(entry?.mtimeMs).toBe(fs.statSync(filePath).mtimeMs);
    });

    it('excludes trivial session stubs from pending counts and estimates', async () => {
        writeSession('real.jsonl', 'real');
        const trivialPath = writeTrivialSession('stub.jsonl');

        const result = await manager(fakeDigester()).scan(folders());

        expect(result.buckets.newFiles).toHaveLength(2);
        expect(result.processableFiles).toHaveLength(1);
        expect(result.pendingCount).toBe(1);
        expect(result.skippedTrivialFiles.map((file) => file.filePath)).toEqual([trivialPath]);
        expect(result.estimatedOutputTokens).toBeGreaterThan(0);
    });
});

describe('IngestManager.run', () => {
    it('digests pending sessions, upserts deterministic ids, and records the ledger', async () => {
        const filePath = writeSession('a.jsonl', 'sess-a');
        const backend = fakeBackend();
        const mgr = manager(fakeDigester());

        const progress = await mgr.run({ folders: folders() }, backend);
        expect(progress.state).toBe('done');
        expect(progress.processed).toBe(1);
        expect(backend.imported).toHaveLength(1);
        expect(backend.imported[0].id).toBe('chat:claude:sess-a');
        expect(backend.imported[0].content).toContain(`Full transcript: ${filePath}`);
        expect(ledger.getEntry(filePath)?.memoryId).toBe('chat:claude:sess-a');

        // Second run: nothing pending.
        const second = await mgr.run({ folders: folders() }, backend);
        expect(second.total).toBe(0);
        expect(backend.imported).toHaveLength(1);
    });

    it('attaches a cleaned plain-text transcript blob without inlining it in content', async () => {
        const filePath = writeSession('a.jsonl', 'sess-a');
        const rawTranscript = fs.readFileSync(filePath, 'utf8');
        const backend = fakeBackend();
        await manager(fakeDigester()).run({ folders: folders() }, backend);

        const record = backend.imported[0];
        expect(record.attachments).toHaveLength(1);
        expect(record.attachments![0].id).toBe('transcript');
        expect(record.attachments![0].caption).toBe('Full transcript (source file)');
        expect(record.attachments![0].mimeType).toBe('text/plain');
        const cleaned = Buffer.from(record.attachments![0].data, 'base64').toString('utf8');
        // Cleaned User/Assistant form — not the raw agent JSONL wire log.
        expect(cleaned).toContain('User:');
        expect(cleaned).toContain('Assistant:');
        expect(cleaned).toContain('done');
        expect(cleaned).not.toBe(rawTranscript);
        expect(cleaned).not.toContain('"type":"user"');
        // Digest content stays the summary — not the transcript body.
        expect(record.content).not.toContain('"type":"user"');
        expect(record.content).toContain('It got done.');
        expect(record.content).toContain(`Full transcript: ${filePath}`);
    });

    it('records the prompt hash and skips unchanged content instead of re-digesting', async () => {
        const filePath = writeSession('a.jsonl', 'sess-a');
        const backend = fakeBackend();
        const digest = jest.fn(async () => ({
            title: 'ok', whatWasDone: 'w',
            howToReproduce: [], toolsAndServices: [], credentialsAndConfig: [], gotchas: [],
        }));
        const mgr = manager(fakeDigester({ digest }));

        await mgr.run({ folders: folders() }, backend);
        expect(ledger.getEntry(filePath)?.promptHash).toMatch(/^[0-9a-f]{64}$/);
        expect(digest).toHaveBeenCalledTimes(1);

        // mtime churn only — the run must not pay for an identical digest.
        const old = (Date.now() - ACTIVE_SESSION_WINDOW_MS - 30_000) / 1000;
        fs.utimesSync(filePath, old, old);
        const progress = await mgr.run({ folders: folders() }, backend);
        expect(digest).toHaveBeenCalledTimes(1);
        expect(progress.total).toBe(0);
        expect(progress.skipped).toBe(0);
        expect(ledger.getEntry(filePath)?.mtimeMs).not.toBe(fs.statSync(filePath).mtimeMs);
    });

    it('always ingests only new sessions and leaves changed ones untouched', async () => {
        const changedPath = writeSession('old.jsonl', 'old');
        const backend = fakeBackend();
        const mgr = manager(fakeDigester());
        await mgr.run({ folders: folders() }, backend);

        // Genuinely change the old session and add a brand-new one.
        fs.appendFileSync(changedPath, `\n${JSON.stringify({
            type: 'user',
            sessionId: 'old',
            timestamp: '2026-01-02T00:00:00.000Z',
            message: { role: 'user', content: `more ${FILLER}` },
        })}`, 'utf8');
        const old = (Date.now() - ACTIVE_SESSION_WINDOW_MS - 30_000) / 1000;
        fs.utimesSync(changedPath, old, old);
        writeSession('new.jsonl', 'sess-new');

        const before = ledger.getEntry(changedPath);
        const progress = await mgr.run({ folders: folders() }, backend);
        expect(progress.processed).toBe(1);
        expect(backend.imported.map((record) => record.id)).toEqual(['chat:claude:old', 'chat:claude:sess-new']);
        // The changed session stays visible but can never enter a later run.
        expect(ledger.getEntry(changedPath)).toEqual(before);
        const rescan = await mgr.scan(folders());
        expect(rescan.buckets.changedFiles.map((file) => file.filePath)).toEqual([changedPath]);
        expect(rescan.pendingCount).toBe(0);
    });

    it('counts failures without aborting the run', async () => {
        writeSession('a.jsonl', 'a');
        writeSession('b.jsonl', 'b');
        // Session "a" always fails (exhausts retries); session "b" succeeds.
        const digest = jest.fn(async (session: { sessionId: string }) => {
            if (session.sessionId === 'a') throw new Error('boom');
            return {
                title: 'ok', whatWasDone: 'w',
                howToReproduce: [], toolsAndServices: [], credentialsAndConfig: [], gotchas: [],
            };
        });
        const backend = fakeBackend();
        const progress = await manager(fakeDigester({ digest })).run({ folders: folders() }, backend);
        expect(progress.processed).toBe(1);
        expect(progress.failed).toBe(1);
    }, 30_000);

    it('rejects a second run while one is in flight', async () => {
        writeSession('a.jsonl', 'a');
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const digest = jest.fn(async () => {
            await gate;
            return {
                title: 'ok', whatWasDone: 'w',
                howToReproduce: [], toolsAndServices: [], credentialsAndConfig: [], gotchas: [],
            };
        });
        const mgr = manager(fakeDigester({ digest }));
        const first = mgr.run({ folders: folders() }, fakeBackend());
        expect(mgr.isRunning()).toBe(true);
        await expect(mgr.run({ folders: folders() }, fakeBackend())).rejects.toThrow(/already in progress/);
        release();
        expect((await first).state).toBe('done');
        expect(mgr.isRunning()).toBe(false);
    });

    it('passes the requested model to the digester factory and records the digester model', async () => {
        const filePath = writeSession('a.jsonl', 'sess-a');
        const createDigester = jest.fn(() => fakeDigester());
        const mgr = new IngestManager({ ledger, createDigester });
        await mgr.run({ folders: folders(), model: 'haiku' }, fakeBackend());
        expect(createDigester).toHaveBeenCalledWith('haiku');
        expect(ledger.getEntry(filePath)?.model).toBe('haiku');
    });

    it('marks the run cancelled when cancel() is called mid-run', async () => {
        writeSession('a.jsonl', 'a');
        writeSession('b.jsonl', 'b');
        writeSession('c.jsonl', 'c');
        writeSession('d.jsonl', 'd');
        writeSession('e.jsonl', 'e');
        let mgr!: IngestManager;
        const digest = jest.fn(async () => {
            mgr.cancel();
            return {
                title: 'ok', whatWasDone: 'w',
                howToReproduce: [], toolsAndServices: [], credentialsAndConfig: [], gotchas: [],
            };
        });
        mgr = manager(fakeDigester({ digest }));
        const progress = await mgr.run({ folders: folders() }, fakeBackend());
        expect(progress.state).toBe('cancelled');
        expect(progress.processed).toBeLessThan(progress.total);
    });
});

function writeSessionAt(name: string, sessionId: string, lastIso: string, firstUser = `task ${FILLER}`): string {
    const filePath = path.join(dir, 'sessions', name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, [
        JSON.stringify({
            type: 'user', sessionId, cwd: '/repo', gitBranch: 'main',
            timestamp: '2026-01-01T00:00:00.000Z',
            message: { role: 'user', content: firstUser },
        }),
        JSON.stringify({
            type: 'assistant', sessionId, timestamp: lastIso,
            message: { role: 'assistant', content: `done ${FILLER}` },
        }),
    ].join('\n'), 'utf8');
    const old = (Date.now() - ACTIVE_SESSION_WINDOW_MS - 60_000) / 1000;
    fs.utimesSync(filePath, old, old);
    return filePath;
}

describe('IngestManager.scan sessions', () => {
    it('lists one summary per processable file, newest activity first, with a one-line title', async () => {
        writeSessionAt('older.jsonl', 'older', '2026-01-02T00:00:00.000Z');
        writeSessionAt('newer.jsonl', 'newer', '2026-03-01T00:00:00.000Z',
            `<command-name>/init</command-name>`);
        writeSessionAt('typed.jsonl', 'typed', '2026-02-01T00:00:00.000Z',
            `Fix   the\n\n signing   step ${'y'.repeat(300)}`);
        writeTrivialSession('stub.jsonl');

        const result = await manager(fakeDigester()).scan(folders());
        expect(result.sessions.map((s) => s.sessionId)).toEqual(['newer', 'typed', 'older']);
        const typed = result.sessions[1];
        expect(typed).toMatchObject({
            source: 'claude', cwd: '/repo', gitBranch: 'main',
            firstTs: Date.parse('2026-01-01T00:00:00.000Z'),
            lastTs: Date.parse('2026-02-01T00:00:00.000Z'),
            turnCount: 2,
        });
        expect(typed.title).toMatch(/^Fix the signing step y+…$/);
        expect(typed.title!.length).toBeLessThanOrEqual(120);
        expect(typed.estimatedInputTokens).toBeGreaterThan(0);
        // Only injected user text exists: it is still better than no title.
        expect(result.sessions[0].title).toBe('<command-name>/init</command-name>');
        expect(result.sessions.reduce((sum, s) => sum + s.estimatedInputTokens, 0))
            .toBeGreaterThanOrEqual(result.estimatedInputTokens);
    });
});

describe('IngestManager.run selection', () => {
    it('does not send a queued session that became active since the run started', async () => {
        const a = writeSession('a.jsonl', 'a');
        const b = writeSession('b.jsonl', 'b');
        const backend = fakeBackend();
        const digester = fakeDigester();
        const mgr = manager({ ...digester, concurrency: 1, digest: async (session) => {
            fs.appendFileSync(session.filePath === a ? b : a, '\n');
            return digester.digest(session);
        } });
        const result = await mgr.run({ folders: folders() }, backend);
        expect(result.saved).toHaveLength(1);
        expect(result.failures).toEqual([expect.objectContaining({ filePath: result.saved[0].filePath === a ? b : a, error: expect.stringMatching(/changed while waiting/) })]);
        expect(backend.imported).toHaveLength(1);
    });

    it('limits a run to requested files and never re-digests ledger-known sessions', async () => {
        const known = writeSession('known.jsonl', 'known');
        const backend = fakeBackend();
        const digest = jest.fn(fakeDigester().digest);
        const mgr = manager(fakeDigester({ digest }));
        await mgr.run({ folders: folders() }, backend);
        expect(digest).toHaveBeenCalledTimes(1);

        const wanted = writeSession('wanted.jsonl', 'wanted');
        writeSession('unwanted.jsonl', 'unwanted');
        const progress = await mgr.run({
            folders: folders(),
            files: [known, wanted, '/nowhere/else.jsonl'],
        }, backend);
        expect(progress.total).toBe(1);
        expect(digest).toHaveBeenCalledTimes(2);
        expect(backend.imported.map((r) => r.id)).toEqual(['chat:claude:known', 'chat:claude:wanted']);
        expect(progress.saved).toEqual([{ filePath: wanted, memoryId: 'chat:claude:wanted', title: 'Did a task' }]);
    });

    it('rejects synchronously when no requested file is eligible', async () => {
        const known = writeSession('known.jsonl', 'known');
        const mgr = manager(fakeDigester());
        await mgr.run({ folders: folders() }, fakeBackend());
        await expect(mgr.start({ folders: folders(), files: [known, '/x.jsonl'] }, fakeBackend()))
            .rejects.toThrow(/No new, non-trivial sessions match the 2 requested file/);
        expect(mgr.isRunning()).toBe(false);
        expect(mgr.getProgress().state).toBe('done');
    });

    it('applies since inclusively to last activity', async () => {
        writeSessionAt('before.jsonl', 'before', '2026-02-01T00:00:00.000Z');
        writeSessionAt('at.jsonl', 'at', '2026-02-01T00:00:01.000Z');
        writeSessionAt('after.jsonl', 'after', '2026-02-02T00:00:00.000Z');
        const backend = fakeBackend();
        const progress = await manager(fakeDigester()).run({
            folders: folders(),
            since: Date.parse('2026-02-01T00:00:01.000Z'),
        }, backend);
        expect(progress.total).toBe(2);
        expect(backend.imported.map((r) => r.id).sort()).toEqual(['chat:claude:after', 'chat:claude:at']);
        await expect(manager(fakeDigester()).start({ folders: folders(), since: Date.parse('2027-01-01') }, backend))
            .rejects.toThrow(/activity since 2027-01-01/);
    });

    it('reports timing, saved and failed sessions, and resets them on the next run', async () => {
        const good = writeSession('good.jsonl', 'good');
        const bad = writeSessionAt('bad.jsonl', 'bad', '2026-01-03T00:00:00.000Z', `Broken session ${FILLER}`);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const digest = jest.fn(async (session: { sessionId: string }) => {
            await gate;
            if (session.sessionId === 'bad') throw new Error('model refused');
            return {
                title: 'Good digest', whatWasDone: 'w',
                howToReproduce: [], toolsAndServices: [], credentialsAndConfig: [], gotchas: [],
            };
        });
        const mgr = manager(fakeDigester({ digest }));
        const { done } = await mgr.start({ folders: folders() }, fakeBackend());
        const mid = mgr.getProgress();
        expect(mid).toMatchObject({ state: 'running', total: 2, saved: [], failures: [] });
        expect(mid.startedAt).toEqual(expect.any(Number));
        expect(mid.finishedAt).toBeUndefined();
        release();
        const progress = await done;
        expect(progress.finishedAt).toBeGreaterThanOrEqual(progress.startedAt!);
        expect(progress.saved).toEqual([{ filePath: good, memoryId: 'chat:claude:good', title: 'Good digest' }]);
        expect(progress.failures).toEqual([{ filePath: bad, title: expect.stringMatching(/^Broken session x+/), error: 'model refused' }]);

        // Retry only the failed path: lists reset, the saved session is not redone.
        digest.mockImplementation(async () => ({
            title: 'Fixed', whatWasDone: 'w',
            howToReproduce: [], toolsAndServices: [], credentialsAndConfig: [], gotchas: [],
        }));
        const retry = await mgr.run({ folders: folders(), files: [bad] }, fakeBackend());
        expect(retry.total).toBe(1);
        expect(retry.failures).toEqual([]);
        expect(retry.saved).toEqual([{ filePath: bad, memoryId: 'chat:claude:bad', title: 'Fixed' }]);
    }, 30_000);

    it('uses the digester concurrency when it declares one', async () => {
        for (const id of ['a', 'b', 'c']) writeSession(`${id}.jsonl`, id);
        let active = 0;
        let peak = 0;
        const digester = {
            ...fakeDigester(),
            concurrency: 1,
            digest: jest.fn(async () => {
                active += 1;
                peak = Math.max(peak, active);
                await new Promise((resolve) => setTimeout(resolve, 5));
                active -= 1;
                return {
                    title: 'ok', whatWasDone: 'w',
                    howToReproduce: [], toolsAndServices: [], credentialsAndConfig: [], gotchas: [],
                };
            }),
        };
        await manager(digester).run({ folders: folders() }, fakeBackend());
        expect(peak).toBe(1);
    });
});

describe('IngestManager scan cache', () => {
    it('re-parses only files whose mtime or size changed, and yields to the event loop on a cold scan', async () => {
        for (let i = 0; i < 60; i++) writeSession(`s${i}.jsonl`, `s${i}`);
        const parse = jest.spyOn(transcriptParser, 'parseSessionFile');
        const mgr = manager(fakeDigester());

        let ticks = 0;
        const ticker = setInterval(() => { ticks += 1; }, 0);
        const cold = await mgr.scan(folders());
        clearInterval(ticker);
        expect(parse).toHaveBeenCalledTimes(60);
        expect(ticks).toBeGreaterThan(0);

        parse.mockClear();
        const warm = await mgr.scan(folders());
        expect(parse).not.toHaveBeenCalled();
        expect(warm.sessions).toEqual(cold.sessions);
        expect(warm.estimatedInputTokens).toBe(cold.estimatedInputTokens);

        // One file grows: only it is re-parsed, and its summary reflects the new content.
        const grown = path.join(dir, 'sessions', 's7.jsonl');
        fs.appendFileSync(grown, `\n${JSON.stringify({
            type: 'user', sessionId: 's7', timestamp: '2026-06-01T00:00:00.000Z',
            message: { role: 'user', content: 'one more turn' },
        })}`, 'utf8');
        const old = (Date.now() - ACTIVE_SESSION_WINDOW_MS - 30_000) / 1000;
        fs.utimesSync(grown, old, old);
        parse.mockClear();
        const after = await mgr.scan(folders());
        expect(parse.mock.calls.map(([filePath]) => filePath)).toEqual([grown]);
        expect(after.sessions[0]).toMatchObject({ sessionId: 's7', turnCount: 3, lastTs: Date.parse('2026-06-01T00:00:00.000Z') });
        parse.mockRestore();
    });
});

describe('IngestManager persisted scan cache', () => {
    const cachePath = () => path.join(dir, '.gemdex', SCAN_CACHE_FILE);

    it('lets a new manager skip parsing unchanged files, and re-parses only changed ones', async () => {
        const a = writeSession('a.jsonl', 'a');
        const b = writeSession('b.jsonl', 'b');
        writeTrivialSession('stub.jsonl');
        const cold = await manager(fakeDigester()).scan(folders());
        expect(cold.pendingCount).toBe(2);
        expect(fs.statSync(cachePath()).mode & 0o777).toBe(0o600);

        const parse = jest.spyOn(transcriptParser, 'parseSessionFile');
        const warm = await manager(fakeDigester()).scan(folders());
        expect(parse).not.toHaveBeenCalled();
        expect(warm.sessions).toEqual(cold.sessions);
        expect(warm.skippedTrivialFiles).toHaveLength(1);
        expect(warm.estimatedInputTokens).toBe(cold.estimatedInputTokens);

        // Same size, new mtime: re-parsed. Same mtime, new size: re-parsed.
        const touched = (Date.now() - ACTIVE_SESSION_WINDOW_MS - 30_000) / 1000;
        fs.utimesSync(a, touched, touched);
        const bStat = fs.statSync(b);
        fs.appendFileSync(b, '\n');
        fs.utimesSync(b, bStat.atime, bStat.mtime);
        parse.mockClear();
        await manager(fakeDigester()).scan(folders());
        expect(parse.mock.calls.map(([filePath]) => filePath).sort()).toEqual([a, b].sort());
        parse.mockRestore();
    });

    it('ignores a cache with another version, a corrupt cache, and invalid entries', async () => {
        writeSession('a.jsonl', 'a');
        await manager(fakeDigester()).scan(folders());
        const saved = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
        expect(saved.version).toBe(SCAN_CACHE_VERSION);
        const parse = jest.spyOn(transcriptParser, 'parseSessionFile');

        fs.writeFileSync(cachePath(), JSON.stringify({ ...saved, version: SCAN_CACHE_VERSION + 1 }));
        await manager(fakeDigester()).scan(folders());
        expect(parse).toHaveBeenCalledTimes(1);

        const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        fs.writeFileSync(cachePath(), '{"version":1,"entr');
        parse.mockClear();
        const recovered = await manager(fakeDigester()).scan(folders());
        expect(parse).toHaveBeenCalledTimes(1);
        expect(recovered.pendingCount).toBe(1);
        error.mockRestore();

        const [filePath] = Object.keys(saved.entries);
        fs.writeFileSync(cachePath(), JSON.stringify({ version: SCAN_CACHE_VERSION, entries: { [filePath]: { summary: 'bogus' } } }));
        parse.mockClear();
        await manager(fakeDigester()).scan(folders());
        expect(parse).toHaveBeenCalledTimes(1);
        parse.mockRestore();
    });

    it('drops entries for deleted files when it next writes', async () => {
        const gone = writeSession('gone.jsonl', 'gone');
        writeSession('kept.jsonl', 'kept');
        await manager(fakeDigester()).scan(folders());
        fs.rmSync(gone);
        writeSession('new.jsonl', 'new');
        await manager(fakeDigester()).scan(folders());
        const entries = Object.keys(JSON.parse(fs.readFileSync(cachePath(), 'utf8')).entries).map((p) => path.basename(p)).sort();
        expect(entries).toEqual(['kept.jsonl', 'new.jsonl']);
    });

    it('labels runs with their trigger', async () => {
        writeSession('a.jsonl', 'a');
        const mgr = manager(fakeDigester());
        await mgr.run({ folders: folders(), trigger: 'auto' }, fakeBackend());
        expect(mgr.getProgress().trigger).toBe('auto');
        writeSession('b.jsonl', 'b');
        await mgr.run({ folders: folders() }, fakeBackend());
        expect(mgr.getProgress().trigger).toBe('manual');
    });
});

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { IngestSelectionError } from 'gemdex-core';
import type {
    IngestManager,
    IngestProgress,
    IngestRunOptions,
    IngestScanResult,
    IngestTarget,
    SessionSummary,
} from 'gemdex-core';
import { AutoIngestScheduler } from './auto-ingest.js';
import { ClientConfigStore } from './cli-config.js';

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

let rootDir: string;
let configStore: ClientConfigStore;

beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemdex-auto-ingest-'));
    configStore = new ClientConfigStore({ rootDir });
});

afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
});

function summary(name: string, activity: { lastTs?: number; mtimeMs: number }): SessionSummary {
    return {
        filePath: `/sessions/${name}.jsonl`,
        source: 'claude',
        sessionId: name,
        ...(activity.lastTs !== undefined && { lastTs: activity.lastTs }),
        mtimeMs: activity.mtimeMs,
        size: 100,
        turnCount: 4,
        estimatedInputTokens: 1000,
    };
}

interface FakeManager {
    manager: Pick<IngestManager, 'scan' | 'run' | 'isRunning' | 'getProgress'>;
    sessions: SessionSummary[];
    scans: number;
    runs: IngestRunOptions[];
    running: boolean;
    progress: IngestProgress;
    /** Replaces the default run behavior. */
    onRun?: (options: IngestRunOptions) => Promise<IngestProgress>;
    scanError?: Error;
}

function fakeManager(sessions: SessionSummary[] = []): FakeManager {
    const fake: FakeManager = {
        sessions,
        scans: 0,
        runs: [],
        running: false,
        progress: { state: 'idle', processed: 0, failed: 0, skipped: 0, total: 0, saved: [], failures: [] },
        manager: undefined as unknown as FakeManager['manager'],
    };
    fake.manager = {
        scan: async () => {
            fake.scans += 1;
            if (fake.scanError) throw fake.scanError;
            return { sessions: fake.sessions } as unknown as IngestScanResult;
        },
        run: async (options) => {
            fake.runs.push(options);
            if (fake.onRun) return fake.onRun(options);
            fake.progress = {
                state: 'done', trigger: options.trigger, processed: options.files?.length ?? 0, failed: 0, skipped: 0,
                total: options.files?.length ?? 0, saved: [], failures: [],
            };
            return fake.progress;
        },
        isRunning: () => fake.running,
        getProgress: () => fake.progress,
    };
    return fake;
}

interface Timers {
    pending: Array<{ callback: () => void; ms: number; cleared: boolean }>;
    setTimer: (callback: () => void, ms: number) => unknown;
    clearTimer: (handle: unknown) => void;
    live: () => Array<{ callback: () => void; ms: number }>;
}

function fakeTimers(): Timers {
    const timers: Timers = {
        pending: [],
        setTimer: (callback, ms) => {
            const handle = { callback, ms, cleared: false };
            timers.pending.push(handle);
            return handle;
        },
        clearTimer: (handle) => { (handle as { cleared: boolean }).cleared = true; },
        live: () => timers.pending.filter((timer) => !timer.cleared),
    };
    return timers;
}

const target: IngestTarget = { importRecords: async () => ({ imported: 0, failed: 0, errors: [] }) };

function scheduler(fake: FakeManager, overrides: Partial<ConstructorParameters<typeof AutoIngestScheduler>[0]> = {}) {
    const timers = fakeTimers();
    let now = NOW;
    const instance = new AutoIngestScheduler({
        configStore,
        manager: () => fake.manager,
        target: () => target,
        ensureReady: async () => undefined,
        folders: () => [{ source: 'claude', path: '/sessions' }],
        now: () => now,
        setTimer: timers.setTimer,
        clearTimer: timers.clearTimer,
        ...overrides,
    });
    return { instance, timers, advance: (ms: number) => { now += ms; } };
}

test('enabling sets since to now, keeps other config keys, and arms a tick shortly after', async () => {
    fs.writeFileSync(configStore.configPath, JSON.stringify({ version: 1, remotes: { a: 1 }, inference: { provider: 'openrouter' } }));
    const { instance, timers } = scheduler(fakeManager());
    instance.update({ enabled: true });

    const stored = JSON.parse(fs.readFileSync(configStore.configPath, 'utf8'));
    assert.equal(stored.autoIngest.enabled, true);
    assert.equal(stored.autoIngest.since, NOW);
    assert.deepEqual(stored.remotes, { a: 1 });
    assert.deepEqual(stored.inference, { provider: 'openrouter' });
    const status = await instance.status();
    assert.equal(status.enabled, true);
    assert.equal(status.intervalMinutes, 60);
    assert.equal(status.since, NOW);
    assert.equal(status.nextRunAt, NOW + 30_000);
    assert.deepEqual(timers.live().map((timer) => timer.ms), [30_000]);

    // Re-sending enabled:true does not move since; an explicit since wins.
    instance.update({ enabled: true });
    assert.equal(configStore.getAutoIngestSettings().since, NOW);
    instance.update({ enabled: false });
    instance.update({ enabled: true, since: 5 });
    assert.equal(configStore.getAutoIngestSettings().since, 5);
});

test('update rejects invalid values without writing anything', () => {
    const { instance } = scheduler(fakeManager());
    for (const body of [
        { enabled: 'yes' },
        { intervalMinutes: 14 },
        { intervalMinutes: 1441 },
        { intervalMinutes: 30.5 },
        { since: -1 },
        { since: '2026-01-01' },
        { enabled: true, intervalMinutes: 5 },
    ]) {
        assert.throws(() => instance.update(body), Error, JSON.stringify(body));
    }
    assert.equal(fs.existsSync(configStore.configPath), false);
});

test('disabling cancels the timer; changing the interval re-arms it', async () => {
    const { instance, timers } = scheduler(fakeManager());
    instance.update({ enabled: true });
    instance.update({ intervalMinutes: 15 });
    assert.deepEqual(timers.live().map((timer) => timer.ms), [15 * MINUTE]);
    instance.update({ enabled: false });
    assert.equal(timers.live().length, 0);
    const status = await instance.status();
    assert.equal(status.nextRunAt, undefined);
    assert.equal(status.pendingCount, undefined);
});

test('a tick never picks sessions whose last activity is older than since', async () => {
    const since = NOW - 10 * MINUTE;
    const fake = fakeManager([
        summary('old', { lastTs: since - 1, mtimeMs: NOW - MINUTE }),
        summary('edge', { lastTs: since, mtimeMs: NOW - MINUTE }),
        summary('new', { lastTs: since + 1, mtimeMs: since + 1 }),
        summary('old-mtime', { mtimeMs: since - 1 }),
        summary('new-mtime', { mtimeMs: since + 5 }),
    ]);
    const { instance, timers } = scheduler(fake);
    instance.update({ enabled: true, since, intervalMinutes: 20 });
    assert.equal(instance.status().pendingCount, undefined, 'polling must not scan before the first tick');

    await instance.tick();
    assert.equal(fake.runs.length, 1);
    const [run] = fake.runs;
    assert.deepEqual(run.files, ['/sessions/edge.jsonl', '/sessions/new.jsonl', '/sessions/new-mtime.jsonl']);
    assert.equal(run.since, since);
    assert.equal(run.trigger, 'auto');
    assert.equal(run.model, undefined);

    const status = await instance.status();
    assert.equal(status.lastRunAt, NOW);
    assert.equal(status.lastSaved, 3);
    assert.equal(status.lastFailed, 0);
    assert.equal(status.lastError, undefined);
    assert.equal(status.running, false);
    assert.deepEqual(timers.live().map((timer) => timer.ms), [20 * MINUTE]);
});

test('a tick with nothing eligible records the check and does not start a run', async () => {
    const fake = fakeManager([summary('old', { lastTs: NOW - 2 * MINUTE, mtimeMs: NOW - 2 * MINUTE })]);
    const { instance } = scheduler(fake);
    instance.update({ enabled: true, since: NOW - MINUTE });
    await instance.tick();
    assert.equal(fake.runs.length, 0);
    const status = await instance.status();
    assert.equal(status.lastRunAt, NOW);
    assert.equal(status.lastSaved, 0);
});

test('polling status does not scan session folders', () => {
    const fake = fakeManager([summary('a', { mtimeMs: NOW })]);
    const { instance } = scheduler(fake);
    instance.update({ enabled: true, since: NOW + 60 * MINUTE });
    assert.equal(instance.status().pendingCount, undefined);
    assert.equal(fake.scans, 0);
});

test('disabling during a scan prevents the scheduled run', async () => {
    const fake = fakeManager([summary('after-enable', { lastTs: NOW + 1, mtimeMs: NOW })]);
    const { instance } = scheduler(fake);
    const scan = fake.manager.scan;
    fake.manager.scan = async (folders) => {
        const result = await scan(folders);
        instance.update({ enabled: false });
        return result;
    };
    instance.update({ enabled: true });
    await instance.tick();
    assert.equal(fake.scans, 1);
    assert.equal(fake.runs.length, 0);
    assert.equal(instance.status().nextRunAt, undefined);
});

test('a tick skips while a manual run is in progress and never starts a second run', async () => {
    const fake = fakeManager([summary('a', { mtimeMs: NOW })]);
    fake.running = true;
    const { instance, timers } = scheduler(fake);
    instance.update({ enabled: true, since: 0 });
    await instance.tick();
    assert.equal(fake.scans, 0);
    assert.equal(fake.runs.length, 0);
    assert.equal((await instance.status()).lastError, undefined);
    assert.deepEqual(timers.live().map((timer) => timer.ms), [60 * MINUTE]);
});

test('a manual run that starts between the scan and the auto start wins without an error', async () => {
    const fake = fakeManager([summary('a', { mtimeMs: NOW })]);
    fake.onRun = async () => {
        fake.running = true; // the manual run owns the manager now
        throw new Error('An ingestion run is already in progress.');
    };
    const { instance } = scheduler(fake);
    instance.update({ enabled: true, since: 0 });
    await instance.tick();
    const status = await instance.status();
    assert.equal(status.lastError, undefined);
    assert.equal(status.lastRunAt, undefined);
});

test('a tick skips, and says why, when the provider is not ready or the store is not mounted', async () => {
    const fake = fakeManager([summary('a', { mtimeMs: NOW })]);
    const { instance, timers } = scheduler(fake, {
        ensureReady: async () => { throw new Error('Auto-ingest needs an OpenRouter API key. Add one in Settings.'); },
    });
    instance.update({ enabled: true, since: 0 });
    await instance.tick();
    assert.equal(fake.scans, 0);
    assert.equal(fake.runs.length, 0);
    assert.match((await instance.status()).lastError ?? '', /needs an OpenRouter API key/);
    assert.deepEqual(timers.live().map((timer) => timer.ms), [60 * MINUTE]);

    const unmounted = scheduler(fake, { target: () => null });
    await unmounted.instance.tick();
    assert.match((await unmounted.instance.status()).lastError ?? '', /Install the local model/);
    assert.equal(fake.runs.length, 0);
});

test('scan and run failures are recorded, never thrown, and the next tick clears them', async () => {
    const fake = fakeManager([summary('a', { mtimeMs: NOW }), summary('b', { mtimeMs: NOW })]);
    fake.scanError = new Error('disk unreadable');
    const { instance } = scheduler(fake);
    instance.update({ enabled: true, since: 0 });
    await instance.tick();
    assert.equal((await instance.status()).lastError, 'disk unreadable');

    fake.scanError = undefined;
    fake.onRun = async () => {
        fake.progress = { state: 'failed', trigger: 'auto', processed: 1, failed: 1, skipped: 0, total: 2, error: 'store offline', saved: [], failures: [] };
        throw new Error('store offline');
    };
    await instance.tick();
    let status = await instance.status();
    assert.equal(status.lastError, 'store offline');
    assert.equal(status.lastSaved, 1);
    assert.equal(status.lastFailed, 1);

    fake.onRun = async () => {
        throw new IngestSelectionError('No new, non-trivial sessions match.');
    };
    await instance.tick();
    status = await instance.status();
    assert.equal(status.lastError, undefined);
    assert.equal(status.lastSaved, 0);
});

test('start arms a tick only when enabled; stop cancels it; a disabled tick does nothing', async () => {
    const fake = fakeManager([summary('a', { mtimeMs: NOW })]);
    const first = scheduler(fake);
    first.instance.start();
    assert.equal(first.timers.live().length, 0);
    await first.instance.tick();
    assert.equal(fake.scans, 0);

    configStore.setAutoIngestSettings({ enabled: true, since: 0 });
    const second = scheduler(fake);
    second.instance.start();
    assert.deepEqual(second.timers.live().map((timer) => timer.ms), [30_000]);
    second.instance.stop();
    assert.equal(second.timers.live().length, 0);

    // The armed callback runs a tick.
    const third = scheduler(fake);
    third.instance.start();
    third.timers.live()[0].callback();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.runs.length, 1);
});

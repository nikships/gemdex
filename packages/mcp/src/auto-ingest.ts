import * as fs from 'node:fs';
import {
    antigravityPresetFolder,
    claudePresetFolder,
    codexPresetFolder,
    factoryPresetFolder,
    IngestManager,
    IngestScanResult,
    IngestSelectionError,
    IngestSourceFolder,
    IngestTarget,
} from 'gemdex-core';
import {
    AUTO_INGEST_MAX_INTERVAL,
    AUTO_INGEST_MIN_INTERVAL,
    AutoIngestSettings,
    ClientConfigStore,
    validSince,
} from './cli-config.js';
import { errorMessage } from './errors.js';

/** Delay before the first tick after sidecar start or after enabling. */
export const AUTO_INGEST_STARTUP_DELAY_MS = 30_000;

/** `GET|PUT /settings/auto-ingest` response. */
export interface AutoIngestStatus extends AutoIngestSettings {
    /** True while a scheduled check or run is in progress. */
    running: boolean;
    /** When the last scheduled check finished, whether or not it found new sessions. */
    lastRunAt?: number;
    nextRunAt?: number;
    /** Sessions saved / failed by the last scheduled run. */
    lastSaved?: number;
    lastFailed?: number;
    /** Why the last scheduled check did not complete (not ready, scan or run failure). */
    lastError?: string;
    /** New, non-active, non-trivial sessions active at or after `since`. */
    pendingCount?: number;
}

/** Fields accepted by `PUT /settings/auto-ingest`. */
export interface AutoIngestUpdate {
    enabled?: unknown;
    intervalMinutes?: unknown;
    since?: unknown;
}

type TimerHandle = unknown;

export interface AutoIngestDependencies {
    configStore: ClientConfigStore;
    manager: () => Pick<IngestManager, 'scan' | 'run' | 'isRunning' | 'getProgress'>;
    /** The mounted store, or null before the local model is installed. */
    target: () => IngestTarget | null;
    /** Resolves when the selected provider can run; throws a readable reason otherwise. */
    ensureReady: () => Promise<void>;
    /** Defaults to every preset folder that exists plus all custom folders. */
    folders?: () => IngestSourceFolder[];
    now?: () => number;
    setTimer?: (callback: () => void, ms: number) => TimerHandle;
    clearTimer?: (handle: TimerHandle) => void;
    startupDelayMs?: number;
    /** Milliseconds per interval minute (tests shrink it). */
    minuteMs?: number;
}

function defaultSetTimer(callback: () => void, ms: number): TimerHandle {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
}

function defaultClearTimer(handle: TimerHandle): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
}

/** Preset folders that exist on disk, then the user's custom folders. */
export function autoIngestFolders(configStore: ClientConfigStore): IngestSourceFolder[] {
    const presets = [claudePresetFolder(), factoryPresetFolder(), codexPresetFolder(), antigravityPresetFolder()]
        .filter((folder) => fs.existsSync(folder.path));
    const custom = configStore.listIngestFolders().map((folderPath): IngestSourceFolder => ({ source: 'custom', path: folderPath }));
    return [...presets, ...custom];
}

/** Scanned new sessions whose last activity (`lastTs ?? mtimeMs`) is at or after `since`. */
export function eligibleSessionFiles(scan: IngestScanResult, since: number): string[] {
    return scan.sessions
        .filter((session) => (session.lastTs ?? session.mtimeMs) >= since)
        .map((session) => session.filePath);
}

/**
 * Sidecar-owned scheduler that ingests new sessions with the selected
 * provider. Settings live in `config.json` (`autoIngest`); `since` is set when
 * the user enables it, so the existing backlog is never ingested. Runs share
 * the sidecar's IngestManager, so they never overlap a manual run and show up
 * in `GET /ingest/status` with `trigger: 'auto'`.
 */
export class AutoIngestScheduler {
    private readonly deps: AutoIngestDependencies;
    private readonly now: () => number;
    private readonly setTimer: (callback: () => void, ms: number) => TimerHandle;
    private readonly clearTimer: (handle: TimerHandle) => void;
    private readonly startupDelayMs: number;
    private readonly minuteMs: number;
    private timer?: TimerHandle;
    private nextRunAt?: number;
    private ticking = false;
    private lastRunAt?: number;
    private lastSaved?: number;
    private lastFailed?: number;
    private lastError?: string;
    private pendingCount?: number;
    private stopped = false;
    /** Invalidate work awaiting a probe or scan when the user changes its scope. */
    private generation = 0;

    constructor(deps: AutoIngestDependencies) {
        this.deps = deps;
        this.now = deps.now ?? Date.now;
        this.setTimer = deps.setTimer ?? defaultSetTimer;
        this.clearTimer = deps.clearTimer ?? defaultClearTimer;
        this.startupDelayMs = deps.startupDelayMs ?? AUTO_INGEST_STARTUP_DELAY_MS;
        this.minuteMs = deps.minuteMs ?? 60_000;
    }

    settings(): AutoIngestSettings {
        return this.deps.configStore.getAutoIngestSettings();
    }

    /** Arm the first tick when auto-ingest is enabled (sidecar start). */
    start(): void {
        const settings = this.settings();
        if (!settings.enabled) return;
        this.stopped = false;
        this.schedule(this.startupDelayMs);
    }

    /** Cancel the pending tick. An in-flight run is left to finish. */
    stop(): void {
        this.stopped = true;
        this.generation++;
        this.clearPendingTimer();
    }

    private clearPendingTimer(): void {
        if (this.timer !== undefined) this.clearTimer(this.timer);
        this.timer = undefined;
        this.nextRunAt = undefined;
    }

    /**
     * Validate and apply a `PUT /settings/auto-ingest` body; nothing is
     * written when any field is invalid. Enabling sets `since` to now unless
     * one is given, and schedules a tick shortly; disabling cancels the timer.
     */
    update(body: AutoIngestUpdate): void {
        const patch: Partial<AutoIngestSettings> = {};
        if (Object.keys(body).some((key) => !['enabled', 'intervalMinutes', 'since'].includes(key))) {
            throw new Error('Expected only enabled, intervalMinutes or since.');
        }
        if (body.enabled !== undefined) {
            if (typeof body.enabled !== 'boolean') throw new Error("'enabled' must be a boolean.");
            patch.enabled = body.enabled;
        }
        if (body.intervalMinutes !== undefined) {
            const interval = body.intervalMinutes;
            if (typeof interval !== 'number' || !Number.isInteger(interval)
                || interval < AUTO_INGEST_MIN_INTERVAL || interval > AUTO_INGEST_MAX_INTERVAL) {
                throw new Error(`'intervalMinutes' must be a whole number from ${AUTO_INGEST_MIN_INTERVAL} to ${AUTO_INGEST_MAX_INTERVAL}.`);
            }
            patch.intervalMinutes = interval;
        }
        if (body.since !== undefined) {
            if (!validSince(body.since)) {
                throw new Error("'since' must be epoch milliseconds.");
            }
            patch.since = body.since;
        }

        const before = this.settings();
        const enabling = patch.enabled === true && !before.enabled;
        if (enabling && patch.since === undefined) patch.since = this.now();
        if (Object.keys(patch).length === 0) return;
        const after = this.deps.configStore.setAutoIngestSettings(patch);
        if (after.enabled !== before.enabled || after.since !== before.since) {
            this.generation++;
            this.pendingCount = undefined;
        }

        if (!after.enabled) {
            this.stop();
        } else if (enabling) {
            this.stopped = false;
            this.schedule(this.startupDelayMs);
        } else if (patch.intervalMinutes !== undefined && patch.intervalMinutes !== before.intervalMinutes && !this.ticking) {
            this.schedule(after.intervalMinutes * this.minuteMs);
        }
    }

    /** Polling status never scans or probes. Counts describe the most recent tick. */
    status(): AutoIngestStatus {
        const settings = this.settings();
        return {
            ...settings,
            running: this.ticking,
            ...(this.lastRunAt !== undefined && { lastRunAt: this.lastRunAt }),
            ...(this.nextRunAt !== undefined && { nextRunAt: this.nextRunAt }),
            ...(this.lastSaved !== undefined && { lastSaved: this.lastSaved }),
            ...(this.lastFailed !== undefined && { lastFailed: this.lastFailed }),
            ...(this.lastError !== undefined && { lastError: this.lastError }),
            ...(settings.enabled && this.pendingCount !== undefined && { pendingCount: this.pendingCount }),
        };
    }

    /**
     * One scheduled check: when enabled, the store is mounted, the provider is
     * ready and no run is in progress, ingest eligible new sessions. Never
     * throws; failures are kept in `lastError`. Re-arms the timer while enabled.
     */
    async tick(): Promise<void> {
        if (this.ticking || this.stopped) return;
        this.ticking = true;
        this.clearPendingTimer();
        try {
            const settings = this.settings();
            if (!settings.enabled) { this.stop(); return; }
            await this.checkAndRun(settings.since, this.generation);
        } catch (error) {
            this.lastRunAt = this.now();
            this.lastError = errorMessage(error);
        } finally {
            this.ticking = false;
            if (!this.stopped && this.timer === undefined) this.schedule(this.settings().intervalMinutes * this.minuteMs);
        }
    }

    private schedule(delayMs: number): void {
        if (this.timer !== undefined) this.clearTimer(this.timer);
        this.nextRunAt = this.now() + delayMs;
        this.timer = this.setTimer(() => {
            this.clearPendingTimer();
            void this.tick();
        }, delayMs);
    }

    private folders(): IngestSourceFolder[] {
        return (this.deps.folders ?? (() => autoIngestFolders(this.deps.configStore)))();
    }

    private async checkAndRun(since: number, generation: number): Promise<void> {
        const manager = this.deps.manager();
        if (manager.isRunning()) return;
        const target = this.deps.target();
        if (!target) throw new Error('Install the local model before auto-ingest can run.');
        await this.deps.ensureReady();
        if (manager.isRunning() || generation !== this.generation) return;
        const folders = this.folders();
        const files = folders.length > 0 ? eligibleSessionFiles(await manager.scan(folders), since) : [];
        const latest = this.settings();
        if (generation !== this.generation || !latest.enabled || latest.since !== since || manager.isRunning()) return;
        this.pendingCount = files.length;
        if (files.length === 0) {
            this.recordCheck(0, 0);
            return;
        }
        try {
            const progress = await manager.run({ folders, files, since, trigger: 'auto' }, target);
            this.recordCheck(progress.processed, progress.failed);
            this.lastError = progress.failures[0]?.error ?? progress.error;
            if (generation === this.generation) this.pendingCount = files.length - progress.processed;
        } catch (error) {
            // A manual run started between the scan and our start: not an error.
            if (manager.isRunning()) return;
            // The sessions became active or were ingested manually meanwhile.
            if (error instanceof IngestSelectionError) {
                this.recordCheck(0, 0);
                this.pendingCount = undefined;
                return;
            }
            const progress = manager.getProgress();
            if (progress.trigger === 'auto') {
                this.lastSaved = progress.processed;
                this.lastFailed = progress.failed;
            }
            throw error;
        }
    }

    private recordCheck(saved: number, failed: number): void {
        this.lastRunAt = this.now();
        this.lastSaved = saved;
        this.lastFailed = failed;
        this.lastError = undefined;
    }

}

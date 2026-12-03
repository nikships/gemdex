import type { MemoryBackend } from '../memory/backend';
import type { MemoryStore, ParentVectorData } from '../memory/memory-store';
import { estimateCost, estimateTokensForChars } from '../inference/claude-code';
import { DEFAULT_HYGIENE_THRESHOLD, findCandidateClusters } from './candidate-finder';
import { ClusterJudge, JUDGE_CONTENT_CHAR_LIMIT, Judge, JudgeMemberInput, buildJudgePrompt } from './judge';
import { HygieneReportStore } from './hygiene-report';
import {
    HygieneCluster,
    HygieneFinding,
    HygieneProgress,
    HygieneReport,
    HygieneScanResult,
} from './types';

/** Concurrent judge requests during a run. */
const RUN_CONCURRENCY = 4;
/** Retry attempts per cluster. */
const MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 2_000;

/** Output budget assumed per cluster for cost estimates. */
export const ESTIMATED_OUTPUT_TOKENS_PER_CLUSTER = 400;

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface HygieneManagerConfig {
    reportStore?: HygieneReportStore;
    /** Injectable for tests. Defaults to a Claude Code {@link ClusterJudge}. */
    createJudge?: (model: string | undefined) => Judge;
}

export interface HygieneRunOptions {
    model?: string;
    threshold?: number;
    /** Judge only these clusters, intersected with the live clusters at `threshold`. */
    clusterIds?: string[];
}

/** Thrown by {@link HygieneManager.start} when `clusterIds` match no live cluster. */
export class HygieneSelectionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'HygieneSelectionError';
    }
}

/**
 * Orchestrates memory hygiene: cluster similar memories from the vectors
 * already in LanceDB (zero API calls), judge each cluster with Claude (via the local Claude Code CLI)
 * for duplicate/superseded/contradicted verdicts, and persist the report at
 * `~/.gemdex/hygiene.json`. Deletion is applied later by a human via
 * {@link apply}; clusters can be permanently dismissed via {@link dismiss}.
 *
 * One run at a time; progress is polled via {@link getProgress}.
 */
export class HygieneManager {
    private readonly config: HygieneManagerConfig;
    private readonly reportStore: HygieneReportStore;
    private progress: HygieneProgress = { state: 'idle', judged: 0, failed: 0, total: 0 };
    private cancelRequested = false;
    private running = false;

    constructor(config: HygieneManagerConfig = {}) {
        this.config = config;
        this.reportStore = config.reportStore ?? new HygieneReportStore();
    }

    getProgress(): HygieneProgress {
        return { ...this.progress };
    }

    /** The persisted report (written incrementally during a run), or null when none exists. */
    getReport(): HygieneReport | null {
        const report = this.reportStore.getReport() ?? null;
        for (const cluster of report?.clusters ?? []) {
            const kept = new Set(cluster.findings?.filter((f) => f.verdict === 'keep').map((f) => f.memoryId));
            for (const member of cluster.members) {
                const finding = cluster.findings?.find((f) => f.memoryId === member.memoryId);
                if (!finding || finding.verdict === 'keep') continue;
                if (member.contentLength > JUDGE_CONTENT_CHAR_LIMIT) {
                    finding.bulkDeleteBlock = 'The analysis saw only part of this memory.';
                } else if (!finding.supersededBy || !kept.has(finding.supersededBy)) {
                    finding.bulkDeleteBlock = 'The analysis did not identify a retained memory covering this one.';
                }
            }
        }
        return report;
    }

    isRunning(): boolean {
        return this.running;
    }

    cancel(): void {
        this.cancelRequested = true;
    }

    /**
     * Cluster similar memories and estimate the cost of judging them. No LLM
     * calls — clustering runs entirely on the vectors already in LanceDB.
     * Dismissed clusters are filtered out.
     */
    async scan(store: MemoryStore, threshold?: number): Promise<HygieneScanResult> {
        const effectiveThreshold = threshold ?? DEFAULT_HYGIENE_THRESHOLD;
        const parents = await store.listParentsWithVectors();
        const { clusters, dismissedCount } = this.deriveClusters(parents, effectiveThreshold);

        const contentById = new Map(parents.map((p) => [p.id, p]));
        let promptChars = 0;
        for (const cluster of clusters) {
            promptChars += buildJudgePrompt(this.judgeInputs(cluster, contentById)).length;
        }
        const estimatedInputTokens = estimateTokensForChars(promptChars);
        const estimatedOutputTokens = clusters.length * ESTIMATED_OUTPUT_TOKENS_PER_CLUSTER;

        return {
            scannedAt: Date.now(),
            threshold: effectiveThreshold,
            memoryCount: parents.length,
            clusters,
            dismissedCount,
            estimatedInputTokens,
            estimatedOutputTokens,
            estimates: estimateCost(estimatedInputTokens, estimatedOutputTokens),
        };
    }

    /**
     * Judge every candidate cluster with the LLM and persist the findings as
     * a {@link HygieneReport}. Re-derives clusters from the live store so the
     * report reflects current memories. Resolves when the run completes.
     */
    async run(options: HygieneRunOptions, store: MemoryStore): Promise<HygieneProgress> {
        return (await this.start(options, store)).done;
    }

    /**
     * Derive the run's clusters, then judge them in the background. Resolves
     * once the run has started (with `done` settling when it completes), or
     * rejects before any state changes when a run is in progress, clustering
     * fails, or `clusterIds` match no live cluster ({@link HygieneSelectionError}).
     *
     * The report is written when the run starts (every live cluster, the
     * selected ones unjudged), after each judged cluster, and at the end, so a
     * client can review findings while the run continues. A cluster with
     * neither `findings` nor `error` has not been judged yet. With
     * `clusterIds`, clusters outside the selection keep the findings the
     * previous report held for them.
     */
    async start(
        options: HygieneRunOptions,
        store: MemoryStore,
    ): Promise<{ total: number; done: Promise<HygieneProgress> }> {
        if (this.running) throw new Error('A hygiene run is already in progress.');
        this.running = true;
        this.cancelRequested = false;
        let selected: HygieneCluster[];
        let report: HygieneReport;
        let contentById: Map<string, ParentVectorData>;
        try {
            const threshold = options.threshold ?? DEFAULT_HYGIENE_THRESHOLD;
            const parents = await store.listParentsWithVectors();
            const { clusters } = this.deriveClusters(parents, threshold);
            contentById = new Map(parents.map((p) => [p.id, p]));
            const previous = this.reportStore.getReport();

            selected = clusters;
            if (options.clusterIds !== undefined) {
                const requested = new Set(options.clusterIds);
                selected = clusters.filter((c) => requested.has(c.clusterId));
                if (selected.length === 0) {
                    throw new HygieneSelectionError(
                        `None of the ${options.clusterIds.length} requested cluster(s) is a live, undismissed ` +
                        `cluster at threshold ${threshold}. Scan again to refresh the cluster list.`,
                    );
                }
                const judgedBefore = new Map((previous?.clusters ?? []).map((c) => [c.clusterId, c]));
                for (const cluster of clusters) {
                    if (requested.has(cluster.clusterId)) continue;
                    const prior = judgedBefore.get(cluster.clusterId);
                    if (!prior || cluster.members.some((m) => !prior.members.some((p) => p.memoryId === m.memoryId && p.updatedAt === m.updatedAt))) continue;
                    if (prior?.findings !== undefined) cluster.findings = prior.findings;
                    if (prior?.error !== undefined) cluster.error = prior.error;
                }
            }

            report = {
                version: 1,
                scannedAt: Date.now(),
                threshold,
                memoryCount: parents.length,
                clusters,
                deletedIds: previous?.deletedIds ?? [],
            };
        } catch (error) {
            this.running = false;
            throw error;
        }

        this.progress = { state: 'running', judged: 0, failed: 0, total: selected.length, startedAt: Date.now() };
        const done = this.judgeAll(options.model, selected, contentById, report)
            .then(() => {
                this.progress.state = this.cancelRequested ? 'cancelled' : 'done';
            })
            .catch((error: unknown) => {
                this.progress.state = 'failed';
                this.progress.error = error instanceof Error ? error.message : String(error);
                throw error;
            })
            .finally(() => {
                this.progress.finishedAt = Date.now();
                this.running = false;
            })
            .then(() => this.getProgress());
        return { total: selected.length, done };
    }

    private async judgeAll(
        model: string | undefined,
        selected: HygieneCluster[],
        contentById: Map<string, ParentVectorData>,
        report: HygieneReport,
    ): Promise<void> {
        const judge = this.createJudge(model);
        report.model = judge.model;
        const persist = (): void => this.reportStore.setReport(report);
        persist();

        // `concurrency` is optional on Judge (provider-specific parallelism).
        const concurrency = Math.max(1, judge.concurrency ?? RUN_CONCURRENCY);
        const queue = [...selected];
        const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
            for (;;) {
                if (this.cancelRequested) return;
                const cluster = queue.shift();
                if (!cluster) return;
                delete cluster.findings;
                delete cluster.error;
                try {
                    cluster.findings = await this.judgeWithRetry(judge, this.judgeInputs(cluster, contentById));
                    this.progress.judged += 1;
                } catch (error) {
                    cluster.error = error instanceof Error ? error.message : String(error);
                    this.progress.failed += 1;
                    console.error(`[hygiene] failed to judge cluster ${cluster.clusterId}: ${cluster.error}`);
                }
                try {
                    persist();
                } catch (error) {
                    // A failed intermediate write must not abort the run; the final write still runs.
                    console.error(`[hygiene] failed to persist the report: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        });
        await Promise.all(workers);

        report.judgedAt = Date.now();
        persist();
    }

    /**
     * Delete the given memory ids via the backend (sequentially) and record
     * them in the report. Successful deletions are recorded even when a later
     * one fails; the failure is then rethrown.
     */
    async apply(ids: string[], backend: MemoryBackend, scannedAt?: number): Promise<{ deleted: number }> {
        if (scannedAt !== undefined) {
            const report = this.getReport();
            if (!report || report.scannedAt !== scannedAt) throw new Error('The analysis changed. Open the latest report before deleting.');
            const requested = new Set(ids);
            const eligible = new Set<string>();
            for (const cluster of report.clusters) {
                if (!cluster.members.some((member) => requested.has(member.memoryId))) continue;
                if (cluster.error || !cluster.findings?.some((finding) => finding.verdict === 'keep' && cluster.members.some((m) => m.memoryId === finding.memoryId))) continue;
                for (const member of cluster.members) {
                    const current = await backend.get(member.memoryId);
                    if (!current || current.updatedAt !== member.updatedAt) throw new Error('A memory in this group changed or was removed. Scan and analyze again before deleting.');
                    const finding = cluster.findings.find((f) => f.memoryId === member.memoryId);
                    if (finding && !finding.bulkDeleteBlock && finding.verdict !== 'keep' && current.attachments.length === 0) eligible.add(member.memoryId);
                }
            }
            if (ids.some((id) => !eligible.has(id))) throw new Error('Only suggested text-only memories in the current report can be removed in bulk.');
        }
        const deleted: string[] = [];
        try {
            for (const id of ids) {
                await backend.delete(id);
                deleted.push(id);
            }
        } catch (error) {
            this.reportStore.recordDeleted(deleted);
            throw error;
        }
        this.reportStore.recordDeleted(deleted);
        return { deleted: deleted.length };
    }

    /** Permanently dismiss clusters (by stable cluster id) and prune them from the stored report. */
    dismiss(clusterIds: string[]): void {
        this.reportStore.addDismissed(clusterIds);
    }

    private deriveClusters(
        parents: ParentVectorData[],
        threshold: number,
    ): { clusters: HygieneCluster[]; dismissedCount: number } {
        const all = findCandidateClusters(parents, threshold);
        const dismissed = this.reportStore.getDismissed();
        const clusters = all.filter((c) => !dismissed.has(c.clusterId));
        return { clusters, dismissedCount: all.length - clusters.length };
    }

    private judgeInputs(
        cluster: HygieneCluster,
        contentById: Map<string, ParentVectorData>,
    ): JudgeMemberInput[] {
        return cluster.members.map((member) => ({
            memoryId: member.memoryId,
            title: member.title,
            createdAt: member.createdAt,
            updatedAt: member.updatedAt,
            content: contentById.get(member.memoryId)?.fullContent ?? '',
        }));
    }

    private createJudge(model: string | undefined): Judge {
        if (this.config.createJudge) return this.config.createJudge(model);
        return new ClusterJudge({ model });
    }

    private async judgeWithRetry(judge: Judge, members: JudgeMemberInput[]): Promise<HygieneFinding[]> {
        let lastError: unknown;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            if (this.cancelRequested) {
                throw new Error('Hygiene run cancelled');
            }
            try {
                return await judge.judge(members);
            } catch (error) {
                lastError = error;
                if (attempt < MAX_ATTEMPTS && !this.cancelRequested) {
                    await sleep(RETRY_BASE_DELAY_MS * attempt);
                }
            }
        }
        throw lastError;
    }
}

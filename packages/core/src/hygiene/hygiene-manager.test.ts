import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MemoryBackend } from '../memory/backend';
import type { MemoryStore, ParentVectorData } from '../memory/memory-store';
import { clusterIdFor, DEFAULT_HYGIENE_THRESHOLD } from './candidate-finder';
import { HygieneReportStore } from './hygiene-report';
import { HygieneManager } from './hygiene-manager';
import type { Judge, JudgeMemberInput } from './judge';
import { HygieneFinding } from './types';

const DIM = 4;

function axis(index: number): number[] {
    const vec = new Array(DIM).fill(0);
    vec[index] = 1;
    return vec;
}

function parent(id: string, axisIndex: number, updatedAt: number): ParentVectorData {
    return {
        id,
        title: `title ${id}`,
        createdAt: updatedAt - 100,
        updatedAt,
        fullContent: `content of ${id}`,
        vectors: [axis(axisIndex)],
    };
}

/** Two duplicate parents (cluster) + one unrelated parent. */
const PARENTS: ParentVectorData[] = [
    parent('dup-new', 0, 2_000),
    parent('dup-old', 0, 1_000),
    parent('other', 1, 3_000),
];

function fakeStore(parents: ParentVectorData[] = PARENTS): MemoryStore {
    return {
        listParentsWithVectors: jest.fn(async () => parents),
    } as unknown as MemoryStore;
}

function fakeJudge(judge?: jest.Mock): Judge {
    return {
        model: 'haiku',
        judge: judge ?? jest.fn(async (members: JudgeMemberInput[]): Promise<HygieneFinding[]> =>
            members.map((m, index) => index === 0
                ? { memoryId: m.memoryId, verdict: 'keep', confidence: 'high' }
                : { memoryId: m.memoryId, verdict: 'duplicate', supersededBy: members[0].memoryId, confidence: 'high' })),
    };
}

function fakeBackend(overrides: { failOn?: string } = {}): MemoryBackend & { deleted: string[] } {
    const deleted: string[] = [];
    return {
        deleted,
        delete: jest.fn(async (id: string) => {
            if (id === overrides.failOn) throw new Error(`cannot delete ${id}`);
            deleted.push(id);
        }),
    } as unknown as MemoryBackend & { deleted: string[] };
}

let dir: string;
let reportStore: HygieneReportStore;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemdex-hygiene-manager-'));
    reportStore = new HygieneReportStore({ rootDir: path.join(dir, '.gemdex') });
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

function manager(judge: Judge = fakeJudge()): HygieneManager {
    return new HygieneManager({
        reportStore,
        createJudge: () => judge,
    });
}

describe('HygieneManager.scan', () => {
    it('produces clusters with cost estimates and no LLM calls', async () => {
        const judge = fakeJudge();
        const result = await manager(judge).scan(fakeStore());
        expect(result.memoryCount).toBe(3);
        expect(result.clusters).toHaveLength(1);
        expect(result.clusters[0].members.map((m) => m.memoryId)).toEqual(['dup-new', 'dup-old']);
        expect(result.threshold).toBe(DEFAULT_HYGIENE_THRESHOLD);
        expect(result.estimatedInputTokens).toBeGreaterThan(0);
        expect(result.estimatedOutputTokens).toBe(400);
        expect(result.estimates).toEqual([{ model: 'haiku', usd: expect.any(Number) }]);
        expect((judge.judge as jest.Mock)).not.toHaveBeenCalled();
    });

    it('can be constructed with no config', () => {
        const mgr = new HygieneManager();
        expect(mgr.getProgress()).toEqual({ state: 'idle', judged: 0, failed: 0, total: 0 });
        expect(mgr.isRunning()).toBe(false);
    });

    it('filters dismissed clusters and counts them', async () => {
        reportStore.addDismissed([clusterIdFor(['dup-new', 'dup-old'])]);
        const result = await manager().scan(fakeStore());
        expect(result.clusters).toHaveLength(0);
        expect(result.dismissedCount).toBe(1);
    });

    it('honors a custom threshold', async () => {
        const result = await manager().scan(fakeStore(), 0.99);
        expect(result.threshold).toBe(0.99);
    });
});

describe('HygieneManager.run', () => {
    it('judges clusters, writes the report, and reports progress', async () => {
        const mgr = manager();
        const progress = await mgr.run({}, fakeStore());
        expect(progress.state).toBe('done');
        expect(progress.judged).toBe(1);
        expect(progress.failed).toBe(0);
        expect(progress.total).toBe(1);

        const report = reportStore.getReport()!;
        expect(report.version).toBe(1);
        expect(report.model).toBe('haiku');
        expect(report.memoryCount).toBe(3);
        expect(report.clusters).toHaveLength(1);
        expect(report.clusters[0].findings).toEqual([
            { memoryId: 'dup-new', verdict: 'keep', confidence: 'high' },
            { memoryId: 'dup-old', verdict: 'duplicate', supersededBy: 'dup-new', confidence: 'high' },
        ]);
        expect(mgr.isRunning()).toBe(false);
    });

    it('records per-cluster failures and continues', async () => {
        const judge = fakeJudge(jest.fn(async () => { throw new Error('boom'); }));
        const progress = await manager(judge).run({}, fakeStore());
        expect(progress.state).toBe('done');
        expect(progress.judged).toBe(0);
        expect(progress.failed).toBe(1);
        const report = reportStore.getReport()!;
        expect(report.clusters[0].error).toBe('boom');
        expect(report.clusters[0].findings).toBeUndefined();
    }, 30_000);

    it('rejects a second run while one is in flight', async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const judge = fakeJudge(jest.fn(async () => {
            await gate;
            return [];
        }));
        const mgr = manager(judge);
        const first = mgr.run({}, fakeStore());
        await expect(mgr.run({}, fakeStore())).rejects.toThrow(/already in progress/);
        release();
        await first;
    });

    it('cancel stops between clusters', async () => {
        // Many independent clusters: pairs on distinct axes... but DIM=4 caps us,
        // so use two clusters and cancel after the first judge call.
        const parents = [
            parent('a1', 0, 1_000), parent('a2', 0, 2_000),
            parent('b1', 1, 1_000), parent('b2', 1, 2_000),
        ];
        let mgr!: HygieneManager;
        const judge = fakeJudge(jest.fn(async (members: JudgeMemberInput[]): Promise<HygieneFinding[]> => {
            mgr.cancel();
            return members.map((m) => ({ memoryId: m.memoryId, verdict: 'keep', confidence: 'low' }));
        }));
        mgr = new HygieneManager({
            reportStore,
            createJudge: () => judge,
        });
        const progress = await mgr.run({}, fakeStore(parents));
        expect(progress.state).toBe('cancelled');
        expect(progress.judged).toBeLessThan(progress.total);
    });

    it('preserves previously deleted ids across runs', async () => {
        const mgr = manager();
        await mgr.run({}, fakeStore());
        await mgr.apply(['dup-old'], fakeBackend());
        await mgr.run({}, fakeStore());
        expect(reportStore.getReport()!.deletedIds).toEqual(['dup-old']);
    });
});

describe('HygieneManager.apply', () => {
    it('protects an unseen tail and a missing keeper without blocking a fully compared duplicate', async () => {
        const parents = ['retained', 'truncated', 'orphan', 'safe'].map((id, i) => ({
            ...parent(id, 0, 4000 - i), fullContent: 'a'.repeat(id === 'truncated' ? 8001 : 8000),
        }));
        const judge = fakeJudge(jest.fn(async (members: JudgeMemberInput[]) => members.map(({ memoryId }) => ({
            memoryId, confidence: 'high', verdict: memoryId === 'retained' ? 'keep' : 'duplicate',
            supersededBy: memoryId === 'orphan' ? 'missing-id' : 'retained',
        }))));
        const mgr = manager(judge);
        await mgr.run({}, fakeStore(parents));
        const report = mgr.getReport()!;
        const blocked = report.clusters[0].findings!.filter((f) => f.bulkDeleteBlock).map((f) => f.memoryId);
        expect(blocked).toEqual(['truncated', 'orphan']);
        const backend = fakeBackend();
        backend.get = async (id) => {
            const p = parents.find((p) => p.id === id)!;
            return { ...p, content: p.fullContent, attachments: [] };
        };
        for (const id of blocked) await expect(mgr.apply([id, 'safe'], backend, report.scannedAt)).rejects.toThrow(/Only suggested/);
        await mgr.apply(['safe'], backend, report.scannedAt);
        expect(backend.deleted).toEqual(['safe']);
    });

    it('refuses a reviewed batch if the report, a keeper, or an attachment makes it unsafe', async () => {
        const mgr = manager();
        await mgr.run({}, fakeStore());
        const stamp = mgr.getReport()!.scannedAt;
        const backend = fakeBackend();
        const memories = PARENTS.map((p) => ({ ...p, content: p.fullContent, attachments: [] }));
        backend.get = async (id) => memories.find((m) => m.id === id) ?? null;
        await expect(mgr.apply(['dup-old'], backend, stamp - 1)).rejects.toThrow(/analysis changed/);
        await expect(mgr.apply(['dup-old', 'dup-new'], backend, stamp)).rejects.toThrow(/Only suggested/);
        memories[0].updatedAt++;
        await expect(mgr.apply(['dup-old'], backend, stamp)).rejects.toThrow(/memory in this group changed/);
        memories[0].updatedAt--;
        backend.get = async (id) => ({ ...memories.find((m) => m.id === id)!, attachments: id === 'dup-old' ? [{ id: 'transcript', kind: 'file', mimeType: 'text/plain', byteLength: 200 }] : [] });
        await expect(mgr.apply(['dup-old'], backend, stamp)).rejects.toThrow(/text-only/);
        expect(backend.deleted).toEqual([]);
    });

    it('deletes via the backend and records into the report', async () => {
        const mgr = manager();
        await mgr.run({}, fakeStore());
        const backend = fakeBackend();
        const result = await mgr.apply(['dup-old'], backend);
        expect(result.deleted).toBe(1);
        expect(backend.deleted).toEqual(['dup-old']);
        const report = reportStore.getReport()!;
        expect(report.deletedIds).toEqual(['dup-old']);
        // Cluster fell below 2 members → dropped.
        expect(report.clusters).toHaveLength(0);
    });

    it('records successful deletions then rethrows on a failed delete', async () => {
        const mgr = manager();
        await mgr.run({}, fakeStore());
        const backend = fakeBackend({ failOn: 'dup-new' });
        await expect(mgr.apply(['dup-old', 'dup-new'], backend)).rejects.toThrow(/cannot delete dup-new/);
        expect(backend.deleted).toEqual(['dup-old']);
        expect(reportStore.getReport()!.deletedIds).toEqual(['dup-old']);
    });
});

describe('HygieneManager.dismiss', () => {
    it('adds dismissals and prunes the stored report', async () => {
        const mgr = manager();
        await mgr.run({}, fakeStore());
        const clusterId = reportStore.getReport()!.clusters[0].clusterId;
        mgr.dismiss([clusterId]);
        expect(reportStore.getReport()!.clusters).toHaveLength(0);
        // A later scan filters the dismissed cluster.
        const rescan = await mgr.scan(fakeStore());
        expect(rescan.clusters).toHaveLength(0);
        expect(rescan.dismissedCount).toBe(1);
    });
});

describe('HygieneManager incremental runs', () => {
    const TWO_CLUSTERS = [
        parent('a1', 0, 1_000), parent('a2', 0, 2_000),
        parent('b1', 1, 1_000), parent('b2', 1, 2_000),
    ];

    it('persists judged findings mid-run; unjudged clusters have neither findings nor error', async () => {
        const gates = new Map<string, () => void>();
        const judge = fakeJudge(jest.fn((members: JudgeMemberInput[]) => new Promise<HygieneFinding[]>((resolve) => {
            gates.set(members[0].memoryId, () => resolve(members.map((m) => ({
                memoryId: m.memoryId, verdict: 'keep', confidence: 'low',
            }))));
        })));
        const mgr = new HygieneManager({ reportStore, createJudge: () => ({ ...judge, concurrency: 2 }) });
        const { total, done } = await mgr.start({}, fakeStore(TWO_CLUSTERS));
        expect(total).toBe(2);
        await new Promise((resolve) => setImmediate(resolve));

        // Started: every cluster listed, none judged, no judgedAt yet.
        let report = reportStore.getReport()!;
        expect(report.judgedAt).toBeUndefined();
        expect(report.clusters).toHaveLength(2);
        expect(report.clusters.every((c) => c.findings === undefined && c.error === undefined)).toBe(true);
        expect(mgr.getProgress()).toMatchObject({ state: 'running', startedAt: expect.any(Number) });

        gates.get('a2')!();
        await new Promise((resolve) => setImmediate(resolve));
        report = reportStore.getReport()!;
        const byFirst = new Map(report.clusters.map((c) => [c.members[0].memoryId, c]));
        expect(byFirst.get('a2')!.findings).toHaveLength(2);
        expect(byFirst.get('b2')!.findings).toBeUndefined();
        expect(byFirst.get('b2')!.error).toBeUndefined();

        // A human dismisses the judged cluster while the run continues.
        mgr.dismiss([byFirst.get('a2')!.clusterId]);
        gates.get('b2')!();
        const progress = await done;
        expect(progress.state).toBe('done');
        expect(progress.finishedAt).toBeGreaterThanOrEqual(progress.startedAt!);
        report = reportStore.getReport()!;
        expect(report.judgedAt).toEqual(expect.any(Number));
        expect(report.clusters.map((c) => c.members[0].memoryId)).toEqual(['b2']);
        expect(report.clusters[0].findings).toHaveLength(2);
    });

    it('keeps ids deleted mid-run out of the final report', async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const judge = fakeJudge(jest.fn(async (members: JudgeMemberInput[]) => {
            await gate;
            return members.map((m) => ({ memoryId: m.memoryId, verdict: 'keep' as const, confidence: 'low' as const }));
        }));
        const mgr = manager(judge);
        const { done } = await mgr.start({}, fakeStore(TWO_CLUSTERS));
        await mgr.apply(['a1'], fakeBackend());
        release();
        await done;
        const report = reportStore.getReport()!;
        expect(report.deletedIds).toEqual(['a1']);
        expect(report.clusters.map((c) => c.members.map((m) => m.memoryId))).toEqual([['b2', 'b1']]);
    });

    it('judges only requested clusters and keeps prior findings for the rest', async () => {
        const judgeFn = jest.fn(async (members: JudgeMemberInput[]): Promise<HygieneFinding[]> =>
            members.map((m) => ({ memoryId: m.memoryId, verdict: 'keep', confidence: 'low' })));
        const mgr = manager(fakeJudge(judgeFn));
        await mgr.run({}, fakeStore(TWO_CLUSTERS));
        expect(judgeFn).toHaveBeenCalledTimes(2);
        const bId = clusterIdFor(['b1', 'b2']);

        const progress = await mgr.run({ clusterIds: [bId, 'stale-id'] }, fakeStore(TWO_CLUSTERS));
        expect(progress.total).toBe(1);
        expect(judgeFn).toHaveBeenCalledTimes(3);
        expect(judgeFn.mock.calls[2][0].map((m) => m.memoryId)).toEqual(['b2', 'b1']);
        const report = reportStore.getReport()!;
        expect(report.clusters).toHaveLength(2);
        expect(report.clusters.every((c) => c.findings?.length === 2)).toBe(true);
    });

    it('rejects clusterIds that match no live cluster without starting', async () => {
        const mgr = manager();
        await expect(mgr.start({ clusterIds: ['nope'] }, fakeStore())).rejects.toThrow(/None of the 1 requested cluster/);
        expect(mgr.isRunning()).toBe(false);
        expect(mgr.getProgress().state).toBe('idle');
        expect(reportStore.getReport()).toBeUndefined();
    });

    it('keeps partial findings when cancelled', async () => {
        let mgr!: HygieneManager;
        const judge = fakeJudge(jest.fn(async (members: JudgeMemberInput[]): Promise<HygieneFinding[]> => {
            mgr.cancel();
            return members.map((m) => ({ memoryId: m.memoryId, verdict: 'keep', confidence: 'low' }));
        }));
        mgr = new HygieneManager({ reportStore, createJudge: () => ({ ...judge, concurrency: 1 }) });
        const progress = await mgr.run({}, fakeStore(TWO_CLUSTERS));
        expect(progress.state).toBe('cancelled');
        const report = reportStore.getReport()!;
        expect(report.clusters.filter((c) => c.findings !== undefined)).toHaveLength(1);
        expect(report.clusters.filter((c) => c.findings === undefined && c.error === undefined)).toHaveLength(1);
    });
});

describe('HygieneManager.dismiss in bulk', () => {
    it('dismisses 150 clusters at once and prunes them from the stored report', async () => {
        const parents: ParentVectorData[] = [];
        for (let i = 0; i < 160; i++) {
            const vec = [Math.cos(i), Math.sin(i), Math.cos(i * 7), Math.sin(i * 7)];
            for (const suffix of ['x', 'y']) {
                parents.push({
                    id: `m${i}${suffix}`, title: `m${i}${suffix}`, createdAt: 1, updatedAt: suffix === 'x' ? 2 : 1,
                    fullContent: `memory ${i}`, vectors: [vec],
                });
            }
        }
        const mgr = manager();
        const scan = await mgr.scan(fakeStore(parents), 0.999999);
        expect(scan.clusters).toHaveLength(160);
        await mgr.run({ threshold: 0.999999 }, fakeStore(parents));
        const ids = scan.clusters.slice(0, 150).map((c) => c.clusterId);
        mgr.dismiss(ids);
        expect(reportStore.getReport()!.clusters).toHaveLength(10);
        expect(reportStore.getDismissed().size).toBe(150);
        const rescan = await mgr.scan(fakeStore(parents), 0.999999);
        expect(rescan.clusters).toHaveLength(10);
        expect(rescan.dismissedCount).toBe(150);
    });
});

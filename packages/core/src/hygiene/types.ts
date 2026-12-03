/**
 * Shared types for the memory-hygiene feature: clustering near-duplicate /
 * superseded / contradicted memories from the vectors already in LanceDB,
 * judging each cluster with Claude via the local Claude Code CLI, and persisting a report a human
 * reviews before any deletion is applied.
 */

import type { ModelCostEstimate } from '../inference/claude-code';

/** The judge's verdict for one memory within a cluster. */
export type HygieneVerdictKind = 'keep' | 'duplicate' | 'superseded' | 'contradicted';

/** How much the judge would stake on a non-keep verdict. */
export type HygieneConfidence = 'high' | 'medium' | 'low';

/** One per-memory verdict produced by the LLM judge. */
export interface HygieneFinding {
    memoryId: string;
    verdict: HygieneVerdictKind;
    /** id of the newer memory that supersedes/contradicts this one */
    supersededBy?: string;
    /** short quoted evidence: the stale claim vs the newer contradicting claim */
    evidence?: string;
    confidence: HygieneConfidence;
    /** Present in the review response when the verdict isn't safe to apply in bulk. */
    bulkDeleteBlock?: string;
}

/** Summary of one memory inside a candidate cluster. */
export interface HygieneClusterMember {
    memoryId: string;
    title: string;
    createdAt: number;
    updatedAt: number;
    contentLength: number;
    /** Absent on older reports. Attachment bytes aren't part of the judge prompt. */
    attachmentCount?: number;
    /**
     * First ~280 characters of the memory's content, whitespace-collapsed.
     * Reports written before this field existed load with `''`.
     */
    preview: string;
}

/** A group of similar memories found by centroid clustering. */
export interface HygieneCluster {
    /** sha256 of the sorted member ids — stable identity for dismissals */
    clusterId: string;
    members: HygieneClusterMember[];
    /** max pairwise centroid cosine similarity within the cluster */
    similarity: number;
    /** Set once judged. A cluster with neither `findings` nor `error` is not judged yet. */
    findings?: HygieneFinding[];
    error?: string;
}

/** Result of a scan: clusters + cost estimates, before any LLM judging. */
export interface HygieneScanResult {
    scannedAt: number;
    threshold: number;
    memoryCount: number;
    /** Dismissed clusters already filtered out. */
    clusters: HygieneCluster[];
    dismissedCount: number;
    estimatedInputTokens: number;
    estimatedOutputTokens: number;
    estimates: ModelCostEstimate[];
}

/**
 * The persisted hygiene report (`~/.gemdex/hygiene.json`). A run writes it as
 * it goes, so mid-run it already holds judged findings; `judgedAt` is set when
 * the run finishes.
 */
export interface HygieneReport {
    version: 1;
    scannedAt: number;
    judgedAt?: number;
    model?: string;
    threshold: number;
    memoryCount: number;
    clusters: HygieneCluster[];
    /** ids deleted via apply(), appended over time */
    deletedIds: string[];
}

/** Live progress for an in-flight (or finished) hygiene judging run. */
export interface HygieneProgress {
    state: 'idle' | 'running' | 'done' | 'failed' | 'cancelled';
    judged: number;
    failed: number;
    total: number;
    error?: string;
    /** Epoch milliseconds when the current/last run started and finished. */
    startedAt?: number;
    finishedAt?: number;
}

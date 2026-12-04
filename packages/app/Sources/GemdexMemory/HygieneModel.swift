import Foundation
import SwiftUI

/// Review-side state for memory hygiene (duplicate pruning). Owned by
/// `AppModel` so the scan, the review position, and the user's selection
/// survive closing and reopening the panel. Clustering, judging, and deletion
/// all happen in the sidecar behind `/hygiene/*`; this model only holds what
/// the user is looking at and what they chose.
@MainActor
final class HygieneModel: ObservableObject {
    enum Phase: Equatable {
        case loading
        case overview
        case running
        case review
    }

    /// Review buckets. A cluster lands in exactly one of them.
    enum Bucket: String, CaseIterable, Identifiable {
        case suggested
        case keepAll
        case failed
        case unjudged

        var id: String { rawValue }

        var label: String {
            switch self {
            case .suggested: return "To review"
            case .keepAll: return "Nothing to delete"
            case .failed: return "Failed"
            case .unjudged: return "Not analyzed"
            }
        }
    }

    struct ApplyProgress: Equatable {
        var done: Int
        var total: Int
    }

    weak var app: AppModel?

    @Published var phase: Phase = .loading
    @Published private(set) var envelope: HygieneReportEnvelope?
    @Published private(set) var scan: HygieneScanSummary?
    @Published private(set) var scanning = false
    /// Similarity threshold for the next scan. nil = sidecar default.
    @Published var threshold: Double?
    /// Remaining clusters under review (members already deleted are pruned).
    @Published private(set) var clusters: [HygieneCluster] = []
    /// Memory ids the user marked for deletion.
    @Published private(set) var selected: Set<String> = []
    @Published var focusedClusterId: String?
    @Published var bucket: Bucket = .suggested
    @Published var search = "" {
        didSet { alignFocus() }
    }
    @Published private(set) var busy = false
    @Published var error: String?
    @Published private(set) var applyProgress: ApplyProgress?
    /// Running total deleted in this review session (shown as a toast line).
    @Published private(set) var deletedThisSession = 0
    @Published private(set) var dismissedThisSession = 0
    /// Full memory bodies fetched on demand for the focused cluster.
    @Published private(set) var bodies: [String: String] = [:]

    /// Clusters the user has already seen get no automatic preselection when
    /// the report is merged again (live review while a run continues).
    private var seenClusterIds: Set<String> = []
    private var reportPollTask: Task<Void, Never>?
    private var scanGeneration = 0

    // MARK: - Derived state

    func bucket(of cluster: HygieneCluster) -> Bucket {
        if cluster.error != nil { return .failed }
        guard cluster.findings != nil else { return .unjudged }
        return suggestedIds(in: cluster).isEmpty ? .keepAll : .suggested
    }

    func clusters(in bucket: Bucket) -> [HygieneCluster] {
        clusters.filter { self.bucket(of: $0) == bucket }
    }

    func count(_ bucket: Bucket) -> Int {
        clusters.reduce(0) { $0 + (self.bucket(of: $1) == bucket ? 1 : 0) }
    }

    /// Clusters shown in the review list: current bucket + search filter.
    var visibleClusters: [HygieneCluster] {
        let query = search.trimmingCharacters(in: .whitespaces).lowercased()
        return clusters.filter { cluster in
            guard bucket(of: cluster) == bucket else { return false }
            guard !query.isEmpty else { return true }
            return cluster.members.contains {
                $0.displayTitle.lowercased().contains(query)
                    || ($0.preview?.lowercased().contains(query) ?? false)
            }
        }
    }

    var focusedCluster: HygieneCluster? {
        guard let focusedClusterId else { return nil }
        return clusters.first { $0.clusterId == focusedClusterId }
    }

    var hasJudgedReport: Bool { envelope?.report?.judgedAt != nil }

    /// Clusters in the last report that still have something to look at.
    var lastReportOpenCount: Int {
        guard let report = envelope?.report else { return 0 }
        let deleted = Set(report.deletedIds)
        return report.clusters.filter { cluster in
            cluster.members.filter { !deleted.contains($0.memoryId) }.count >= 2
        }.count
    }

    func suggestedIds(in cluster: HygieneCluster, highConfidenceOnly: Bool = false) -> [String] {
        let keeper = keeper(of: cluster)?.memoryId
        return cluster.members.compactMap { member in
            guard cluster.error == nil, member.memoryId != keeper, member.attachmentCount == 0 else { return nil }
            guard let finding = cluster.finding(for: member.memoryId), !finding.isKeep, finding.bulkDeleteBlock == nil else { return nil }
            if highConfidenceOnly && !finding.isSafePreselect { return nil }
            return member.memoryId
        }
    }

    func selectedCount(in cluster: HygieneCluster) -> Int {
        cluster.members.reduce(0) { $0 + (selected.contains($1.memoryId) ? 1 : 0) }
    }

    /// Memory the cluster keeps: the judge's newest keep verdict, else the newest member.
    func keeper(of cluster: HygieneCluster) -> HygieneClusterMember? {
        let keeps = cluster.members.filter { cluster.finding(for: $0.memoryId)?.isKeep == true }
        return keeps.max { $0.updatedAt < $1.updatedAt } ?? cluster.newestMember
    }

    /// Checked items outside the active bucket/search stay checked for later,
    /// but aren't included in the count, confirmation or deletion request.
    var visibleSelection: Set<String> {
        selected.intersection(visibleClusters.flatMap { $0.members.map(\.memoryId) })
    }

    // MARK: - Loading

    /// Called when the panel opens. Reloads the report, resumes a live run,
    /// and runs the free local scan so the overview shows real numbers
    /// without a click.
    func open() async {
        guard let api = app?.api else { return }
        do {
            let loaded = try await api.hygieneReport()
            envelope = loaded
            await app?.refreshActivityStatus()
            if app?.hygieneStatus?.state == "running" {
                if phase != .review { phase = .running }
                startReportPolling()
                return
            }
            if phase == .review, let report = loaded.report { merge(report: report) }
            // The panel can open before the manager's first index check finishes.
            if app?.embeddingStatus?.legacyMemories == nil && app?.embeddingIsBusy == false {
                await app?.refreshEmbeddingStatus()
            }
            if phase == .loading { phase = .overview }
            if phase == .overview && scan == nil && !scanning && canScan {
                await runScan()
            }
        } catch {
            if app?.handleNeedsInstall(error) == true { return }
            self.error = message(for: error)
            if phase == .loading { phase = .overview }
        }
    }

    /// Pending Gemma media cleanup doesn't prevent comparing current text vectors.
    var canScan: Bool {
        if let required = app?.embeddingStatus?.requiresReembedding { return !required }
        return (app?.legacyMemoryCount ?? 0) == 0 // Older sidecars report only a count.
    }

    func runScan() async {
        guard canScan, let api = app?.api else { return }
        scanGeneration += 1
        let generation = scanGeneration
        scanning = true
        error = nil
        defer { if generation == scanGeneration { scanning = false } }
        do {
            let result = try await api.hygieneScan(threshold: threshold)
            guard generation == scanGeneration else { return }
            scan = result
            if threshold == nil { threshold = result.threshold }
        } catch {
            guard generation == scanGeneration else { return }
            scan = nil // A failed rescan must not leave an older quoted selection actionable.
            if app?.handleNeedsInstall(error) == true { return }
            self.error = message(for: error)
        }
    }

    // MARK: - Analysis run

    /// Judge the scanned clusters. `clusterIds` limits the run to a subset
    /// (re-analyzing failed or unanalyzed groups).
    func startAnalysis(clusterIds: [String]? = nil) async {
        guard let api = app?.api, !busy, !isRunning, !scanning,
              let ids = clusterIds ?? scan?.clusters.map(\.clusterId), !ids.isEmpty else { return }
        await withBusy {
            try await api.hygieneStart(model: nil, threshold: clusterIds == nil ? scan?.threshold : envelope?.report?.threshold, clusterIds: ids)
            self.app?.noteHygieneStarted(total: ids.count)
            if let loaded = try? await api.hygieneReport() { self.envelope = loaded }
            self.phase = .running
            self.startReportPolling()
        }
    }

    /// While a run is going, re-read the incrementally persisted report so
    /// judged clusters can be reviewed before the whole run ends.
    private func startReportPolling() {
        reportPollTask?.cancel()
        reportPollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 2_500_000_000)
                guard !Task.isCancelled, let self, let api = self.app?.api else { return }
                if let loaded = try? await api.hygieneReport() {
                    guard !Task.isCancelled else { return }
                    self.envelope = loaded
                    if self.phase == .review, let report = loaded.report {
                        self.merge(report: report)
                    }
                }
                let state = self.app?.hygieneStatus?.state
                if state != "running" {
                    await self.finishRun()
                    return
                }
            }
        }
    }

    private func finishRun() async {
        reportPollTask = nil
        if let api = app?.api, let loaded = try? await api.hygieneReport() {
            envelope = loaded
        }
        if let message = app?.hygieneStatus?.error, app?.hygieneStatus?.state == "failed" {
            error = message
        }
        if let report = envelope?.report {
            if phase == .review {
                merge(report: report)
            } else {
                enterReview(with: report)
            }
        } else if phase == .running {
            phase = .overview
        }
        scan = nil
    }

    var isRunning: Bool { app?.hygieneStatus?.state == "running" || app?.activities[.hygiene]?.isActive == true }

    /// Review what's judged so far while the run continues.
    func reviewWhileRunning() {
        guard let report = envelope?.report else { return }
        enterReview(with: report)
    }

    // MARK: - Review

    func openLastReport() {
        guard let report = envelope?.report else { return }
        enterReview(with: report)
    }

    func enterReview(with report: HygieneReport) {
        selected = []
        seenClusterIds = []
        clusters = []
        bodies = [:]
        merge(report: report)
        bucket = count(.suggested) > 0 ? .suggested
            : count(.failed) > 0 ? .failed
            : count(.unjudged) > 0 ? .unjudged : .keepAll
        focusedClusterId = visibleClusters.first?.clusterId
        phase = .review
    }

    /// Fold a (possibly newer) report into the review: keep the user's
    /// selection and position, preselect only clusters seen for the first time.
    private func merge(report: HygieneReport) {
        let deleted = Set(report.deletedIds)
        let incoming = report.clusters.compactMap { cluster -> HygieneCluster? in
            let members = cluster.members.filter { !deleted.contains($0.memoryId) }
            guard members.count >= 2 else { return nil }
            return cluster.with(members: members)
        }
        for cluster in incoming where !seenClusterIds.contains(cluster.clusterId) && cluster.findings != nil {
            seenClusterIds.insert(cluster.clusterId)
            selected.formUnion(suggestedIds(in: cluster, highConfidenceOnly: true))
        }
        selected.formIntersection(incoming.flatMap { suggestedIds(in: $0) })
        clusters = incoming
        alignFocus()
    }

    func setBucket(_ next: Bucket) {
        bucket = next
        alignFocus()
    }

    private func alignFocus() {
        if count(bucket) == 0, let remaining = Bucket.allCases.first(where: { count($0) > 0 }) {
            bucket = remaining
        }
        let visible = visibleClusters
        if !visible.contains(where: { $0.clusterId == focusedClusterId }) {
            focusedClusterId = visible.first?.clusterId
        }
    }

    func setDelete(_ on: Bool, member: String, in cluster: HygieneCluster) {
        if !on { selected.remove(member) }
        else if suggestedIds(in: cluster).contains(member) { selected.insert(member) }
    }

    /// Mark every non-keep member of the cluster (any confidence).
    func acceptSuggestion(_ cluster: HygieneCluster) {
        selected.formUnion(suggestedIds(in: cluster))
    }

    func clearSelection(in cluster: HygieneCluster) {
        selected.subtract(cluster.members.map(\.memoryId))
    }

    /// Cycle a cluster: nothing marked → suggestion → nothing.
    func toggleCluster(_ cluster: HygieneCluster) {
        if selectedCount(in: cluster) > 0 {
            clearSelection(in: cluster)
        } else {
            acceptSuggestion(cluster)
        }
    }

    func selectVisibleSuggestions(highConfidenceOnly: Bool = false) {
        let rows = visibleClusters
        if highConfidenceOnly { selected.subtract(rows.flatMap { $0.members.map(\.memoryId) }) }
        selected.formUnion(rows.flatMap { suggestedIds(in: $0, highConfidenceOnly: highConfidenceOnly) })
    }

    func clearVisibleSelection() { selected.subtract(visibleSelection) }

    /// Move focus to the next (or previous) cluster in the visible list.
    func moveFocus(by offset: Int) {
        let list = visibleClusters
        guard !list.isEmpty else { return }
        let index = list.firstIndex { $0.clusterId == focusedClusterId } ?? -1
        let next = min(max(index + offset, 0), list.count - 1)
        focusedClusterId = list[next].clusterId
    }

    /// "Keep all": remember the cluster as reviewed so later scans skip it.
    func keepAll(_ clusters: [HygieneCluster]) async {
        guard !clusters.isEmpty, let api = app?.api else { return }
        let ids = clusters.map(\.clusterId)
        let nextFocus = focusAfterRemoving(Set(ids))
        await withBusy {
            for chunk in stride(from: 0, to: ids.count, by: 200) {
                let batch = Set(ids[chunk..<min(chunk + 200, ids.count)])
                try await api.hygieneDismiss(clusterIds: Array(batch))
                for cluster in clusters where batch.contains(cluster.clusterId) { self.selected.subtract(cluster.members.map(\.memoryId)) }
                self.clusters.removeAll { batch.contains($0.clusterId) }
                self.dismissedThisSession += batch.count
            }
            self.focusedClusterId = nextFocus
        }
        scan = nil
        if let loaded = try? await api.hygieneReport() { envelope = loaded }
        alignFocus()
    }

    private func focusAfterRemoving(_ removed: Set<String>) -> String? {
        let list = visibleClusters
        guard let current = list.firstIndex(where: { $0.clusterId == focusedClusterId }) else {
            return list.first { !removed.contains($0.clusterId) }?.clusterId
        }
        let after = list[current...].first { !removed.contains($0.clusterId) }
        let before = list[..<current].last { !removed.contains($0.clusterId) }
        return (after ?? before)?.clusterId
    }

    /// Delete every selected memory in small sequential batches so progress
    /// is visible and no request can hit the URLSession timeout. A failure
    /// keeps what was already deleted pruned from the review.
    func deleteConfirmed(_ confirmed: Set<String>) async {
        let ids = confirmed.intersection(visibleSelection).sorted()
        guard let api = app?.api, let scannedAt = envelope?.report?.scannedAt, !busy, !ids.isEmpty else { return }
        busy = true
        error = nil
        applyProgress = ApplyProgress(done: 0, total: ids.count)
        var deleted = 0
        var failure: String?
        let batchSize = 10
        for start in stride(from: 0, to: ids.count, by: batchSize) {
            let batch = Array(ids[start..<min(start + batchSize, ids.count)])
            do {
                deleted += try await api.hygieneApply(ids: batch, scannedAt: scannedAt)
            } catch {
                failure = message(for: error)
                break
            }
            prune(deletedIds: Set(batch))
            applyProgress = ApplyProgress(done: start + batch.count, total: ids.count)
        }
        applyProgress = nil
        busy = false
        deletedThisSession += deleted
        if deleted > 0 {
            await app?.refreshList()
            app?.setStatus("Deleted \(deleted) duplicate \(deleted == 1 ? "memory" : "memories").")
        }
        if let loaded = try? await api.hygieneReport(), let report = loaded.report {
            envelope = loaded
            merge(report: report)
        }
        if let failure { error = failure }
    }

    private func prune(deletedIds removed: Set<String>) {
        selected.subtract(removed)
        let focus = focusedClusterId
        clusters = clusters.compactMap { cluster in
            let members = cluster.members.filter { !removed.contains($0.memoryId) }
            guard members.count >= 2 else { return nil }
            return cluster.with(members: members)
        }
        if focus != nil && focusedCluster == nil {
            focusedClusterId = visibleClusters.first?.clusterId
        }
    }

    /// Fetch full bodies for the focused cluster's members (cached).
    func loadBodies(for cluster: HygieneCluster) async {
        guard let api = app?.api else { return }
        for member in cluster.members where bodies[member.memoryId] == nil {
            if let memory = try? await api.getMemory(member.memoryId) {
                bodies[member.memoryId] = memory.content
            }
        }
    }

    func backToOverview() {
        guard !isRunning, !busy else { return }
        phase = .overview
        error = nil
        scan = nil
        if canScan {
            Task { await runScan() }
        }
    }

    // MARK: - Helpers

    private func withBusy(_ work: () async throws -> Void) async {
        busy = true
        error = nil
        defer { busy = false }
        do {
            try await work()
        } catch {
            if app?.handleNeedsInstall(error) == true { return }
            self.error = message(for: error)
        }
    }

    private func message(for error: Error) -> String {
        (error as? APIError)?.message ?? error.localizedDescription
    }
}

extension HygieneCluster {
    func with(members: [HygieneClusterMember]) -> HygieneCluster {
        HygieneCluster(clusterId: clusterId, similarity: similarity, members: members, findings: findings, error: error)
    }
}

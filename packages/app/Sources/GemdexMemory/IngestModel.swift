import Foundation
import SwiftUI

/// Picking and running chat-history ingestion. Owned by `AppModel` so the
/// scan, filters, and the user's session picks survive closing the panel.
/// The sidecar owns scanning, digesting, and the ingest ledger behind
/// `/ingest/*`; this model is the table state and the selection.
@MainActor
final class IngestModel: ObservableObject {
    enum Phase: Equatable {
        case loading
        case pick
        case running
        case finished
    }

    /// Quick time windows for the session table.
    enum Window: String, CaseIterable, Identifiable {
        case day, week, month, quarter, all
        var id: String { rawValue }
        var label: String {
            switch self {
            case .day: return "24 h"
            case .week: return "7 days"
            case .month: return "30 days"
            case .quarter: return "90 days"
            case .all: return "All"
            }
        }
        var seconds: TimeInterval? {
            switch self {
            case .day: return 86_400
            case .week: return 7 * 86_400
            case .month: return 30 * 86_400
            case .quarter: return 90 * 86_400
            case .all: return nil
            }
        }
    }

    weak var app: AppModel?

    @Published var phase: Phase = .loading
    @Published private(set) var sources: IngestSources?
    @Published var selectedPresets: Set<String> = []
    @Published var selectedCustom: Set<String> = []
    @Published private(set) var scan: IngestScanSummary? { didSet { updateVisibleSessions() } }
    @Published private(set) var scanning = false
    @Published var window: Window = .week { didSet { updateVisibleSessions() } }
    @Published var search = "" { didSet { updateVisibleSessions() } }
    @Published var project: String? { didSet { updateVisibleSessions() } }
    /// Session file paths the user wants digested.
    @Published var included: Set<String> = []
    @Published var sortOrder: [KeyPathComparator<IngestSessionSummary>] = [
        KeyPathComparator(\IngestSessionSummary.lastActive, order: .reverse),
    ] { didSet { updateVisibleSessions() } }
    @Published private(set) var busy = false
    @Published var error: String?

    private var scanGeneration = 0
    /// Selection is seeded once per scan; later rescans keep the user's picks.
    private var seededSelection = false

    // MARK: - Derived

    var sessions: [IngestSessionSummary] { scan?.sessions ?? [] }

    // A checkmark changes the selection, not the rows. Don't re-sort a large
    // library for each checkbox, footer number or progress notification.
    private(set) var visibleSessions: [IngestSessionSummary] = []

    private func updateVisibleSessions() {
        let cutoff = window.seconds.map { (Date().timeIntervalSince1970 - $0) * 1000 }
        let query = search.trimmingCharacters(in: .whitespaces).lowercased()
        visibleSessions = sessions.filter { session in
            if let cutoff, session.lastActive < cutoff { return false }
            if let project, session.project != project { return false }
            if !query.isEmpty {
                let haystack = "\(session.displayTitle) \(session.cwd ?? "") \(session.gitBranch ?? "")".lowercased()
                if !haystack.contains(query) { return false }
            }
            return true
        }.sorted(using: sortOrder)
    }

    /// Projects (cwd last component) with session counts inside the time window, busiest first.
    var projects: [(name: String, count: Int)] {
        let cutoff = window.seconds.map { (Date().timeIntervalSince1970 - $0) * 1000 }
        var counts: [String: Int] = [:]
        for session in sessions where cutoff.map({ session.lastActive >= $0 }) ?? true {
            counts[session.project, default: 0] += 1
        }
        return counts.sorted { ($0.value, $1.key) > ($1.value, $0.key) }.map { ($0.key, $0.value) }
    }

    var includedSessions: [IngestSessionSummary] {
        visibleSessions.filter { included.contains($0.filePath) }
    }

    var includedTokens: Int { includedSessions.reduce(0) { $0 + $1.tokens } }

    /// Cost of the included sessions at the selected model's price. Falls
    /// back to scaling the scan's own estimate when the price is unknown.
    var includedCostUsd: Double? {
        guard let scan, scan.pendingCount > 0 else { return nil }
        let outputPerSession = Double(scan.estimatedOutputTokens) / Double(scan.pendingCount)
        let picked = includedSessions
        let inputTokens = Double(picked.reduce(0) { $0 + $1.tokens })
        let outputTokens = outputPerSession * Double(picked.count)
        if let pricing = app?.inferenceSettings?.pricing {
            return (inputTokens * pricing.inputUsdPerMTok + outputTokens * pricing.outputUsdPerMTok) / 1_000_000
        }
        guard let estimate = scan.estimates.first, estimate.model == modelLabel else { return nil }
        let totalWeight = Double(scan.estimatedInputTokens + scan.estimatedOutputTokens)
        guard totalWeight > 0 else { return nil }
        return estimate.usd * (inputTokens + outputTokens) / totalWeight
    }

    var modelLabel: String? { app?.inferenceSettings?.model ?? scan?.estimates.first?.model }

    /// Sessions in the selected source folders (shown while the first scan runs).
    var selectedSessionCount: Int {
        guard let sources else { return 0 }
        let presets = sources.presets.filter { selectedPresets.contains($0.source) }.reduce(0) { $0 + $1.sessionCount }
        let custom = sources.customFolders.filter { selectedCustom.contains($0.path) }.reduce(0) { $0 + $1.sessionCount }
        return presets + custom
    }

    var allVisibleIncluded: Bool {
        let visible = visibleSessions
        return !visible.isEmpty && visible.allSatisfy { included.contains($0.filePath) }
    }

    var hasSourceSelection: Bool { !selectedPresets.isEmpty || !selectedCustom.isEmpty }

    var selectedSourcePayload: [[String: Any]] {
        var payload: [[String: Any]] = selectedPresets.sorted().map { ["source": $0] }
        payload += selectedCustom.sorted().map { ["source": "custom", "path": $0] }
        return payload
    }

    var isRunning: Bool { app?.ingestStatus?.state == "running" || app?.activities[.ingest]?.isActive == true }

    // MARK: - Loading and scanning

    func open() async {
        guard let api = app?.api else { return }
        updateVisibleSessions() // Refresh relative time windows after reopening.
        if app?.inferenceSettings == nil { await app?.loadInferenceSettings() }
        do {
            let loaded = try await api.ingestSources()
            let firstLoad = sources == nil
            apply(sources: loaded)
            if firstLoad {
                for preset in loaded.presets where preset.exists && preset.sessionCount > 0 {
                    selectedPresets.insert(preset.source)
                }
                selectedCustom = Set(loaded.customFolders.filter(\.exists).map(\.path))
            }
            await app?.refreshActivityStatus()
            if isRunning {
                phase = .running
                return
            }
            syncWithActivity()
            if phase == .loading { phase = .pick }
            if phase == .pick && scan == nil && hasSourceSelection {
                await runScan()
            }
        } catch {
            if app?.handleNeedsInstall(error) == true { return }
            self.error = message(for: error)
            if phase == .loading { phase = .pick }
        }
    }

    private func apply(sources loaded: IngestSources) {
        sources = loaded
        app?.noteClaudeCode(loaded.claudeCode)
        selectedCustom.formIntersection(Set(loaded.customFolders.map(\.path)))
    }

    func runScan() async {
        scanGeneration += 1
        let generation = scanGeneration
        guard let api = app?.api, hasSourceSelection else {
            scan = nil
            scanning = false
            return
        }
        scanning = true
        error = nil
        defer { if generation == scanGeneration { scanning = false } }
        do {
            let result = try await api.ingestScan(sources: selectedSourcePayload)
            guard generation == scanGeneration else { return }
            scan = result
            if result.sessions == nil {
                error = "Update the local sidecar to pick individual sessions. No sessions have been sent."
            }
            let live = Set(result.sessions?.map(\.filePath) ?? [])
            included.formIntersection(live)
            if !seededSelection {
                seededSelection = true
                included = Set(visibleSessions.map(\.filePath))
            }
        } catch {
            guard generation == scanGeneration else { return }
            scan = nil
            if app?.handleNeedsInstall(error) == true { return }
            self.error = message(for: error)
        }
    }

    func toggleSource(preset: String) {
        if selectedPresets.contains(preset) { selectedPresets.remove(preset) } else { selectedPresets.insert(preset) }
        rescanSources()
    }

    func toggleSource(custom path: String) {
        if selectedCustom.contains(path) { selectedCustom.remove(path) } else { selectedCustom.insert(path) }
        rescanSources()
    }

    private func rescanSources() {
        scanGeneration += 1
        scan = nil
        Task { await runScan() }
    }

    func addFolder(_ path: String) async {
        await withBusy {
            guard let loaded = try await self.app?.api?.addIngestFolder(path) else { return }
            self.apply(sources: loaded)
            self.selectedCustom.insert(path)
            await self.runScan()
        }
    }

    func removeFolder(_ path: String) async {
        await withBusy {
            guard let loaded = try await self.app?.api?.removeIngestFolder(path) else { return }
            self.apply(sources: loaded)
            await self.runScan()
        }
    }

    // MARK: - Selection

    func toggle(_ session: IngestSessionSummary) {
        if included.contains(session.filePath) { included.remove(session.filePath) } else { included.insert(session.filePath) }
    }

    func includeVisible(_ on: Bool) {
        let paths = visibleSessions.map(\.filePath)
        if on { included.formUnion(paths) } else { included.subtract(paths) }
    }

    /// Include exactly the given rows (table selection → "Include only these").
    func set(_ paths: Set<String>, included on: Bool) {
        if on { included.formUnion(paths) } else { included.subtract(paths) }
    }

    func clearIncluded() { included.removeAll() }

    // MARK: - Running

    func start(files: [String]? = nil) async {
        guard let api = app?.api, !busy, !isRunning, app?.ingestionIsReady == true else { return }
        guard files != nil || (scan?.sessions != nil && !scanning) else { return }
        let picked = files ?? includedSessions.map(\.filePath)
        guard !picked.isEmpty else { return }
        // Retrying an automatic run must not depend on the manual source chips.
        // The file allowlist still limits the run to exactly the failed paths.
        let folders: [[String: Any]] = files == nil ? selectedSourcePayload :
            (sources?.presets.filter(\.exists).map { ["source": $0.source] } ?? []) +
            (sources?.customFolders.filter(\.exists).map { ["source": "custom", "path": $0.path] } ?? [])
        await withBusy {
            try await api.ingestStart(sources: folders, model: nil, files: picked)
            self.app?.noteIngestStarted(total: picked.count)
            self.included.subtract(picked)
            self.phase = .running
        }
    }

    func retryFailed() async {
        let failed = app?.ingestStatus?.failures?.map(\.filePath) ?? []
        guard !failed.isEmpty else { return }
        await start(files: failed)
    }

    /// Called by the view when the Activity Center reports a terminal state.
    func syncWithActivity() {
        let state = app?.ingestStatus?.state
        if state == "running" {
            if phase != .running { phase = .running }
        } else if phase == .running, let state, ["done", "failed", "cancelled"].contains(state) {
            phase = .finished
            scan = nil
            Task { await runScan() }
        }
    }

    func backToPick() {
        phase = .pick
        error = nil
        if scan == nil { Task { await runScan() } }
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

    static func sourceLabel(_ source: String, path: String = "") -> String {
        switch source {
        case "claude": return "Claude Code"
        case "factory": return "Factory CLI"
        case "codex": return "Codex"
        case "antigravity": return "Antigravity"
        default: return path.isEmpty ? "Custom" : (path as NSString).lastPathComponent
        }
    }
}

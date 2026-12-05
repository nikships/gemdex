import SwiftUI

/// Memory hygiene: find and prune duplicate, superseded, or contradicted
/// memories. The free local scan runs as soon as the panel opens; one click
/// sends the similar groups to the AI judge; the review is a two-pane list
/// (groups on the left, the focused group's memories side by side on the
/// right) with bulk selection, so a 100-group report never means 100 pages of
/// scrolling or hundreds of checkbox clicks. Nothing is deleted without the
/// final confirmed "Delete" in the bottom bar.
@MainActor
struct HygieneView: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var hygiene: HygieneModel
    var isEmbedded: Bool = true

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Divider()
            switch hygiene.phase {
            case .loading:
                ProgressView("Loading…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .overview:
                HygieneOverview()
            case .running:
                HygieneRunning()
            case .review:
                HygieneReview()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task { await hygiene.open() }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            Image(systemName: "sparkles")
                .font(.title2)
                .foregroundStyle(Brand.gold)
            VStack(alignment: .leading, spacing: 2) {
                Text("Memory hygiene").font(.title3.bold())
                Text(subtitle)
                    .font(.callout).foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
            if hygiene.phase == .review {
                Button {
                    hygiene.backToOverview()
                } label: {
                    Label("New Scan", systemImage: "arrow.clockwise")
                }
                .disabled(hygiene.busy || hygiene.isRunning)
                .help("Scan again for similar memories")
            }
            PanelCloseButton { model.showHygiene = false }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 14)
    }

    private var subtitle: String {
        switch hygiene.phase {
        case .review:
            return "Pick what to delete. Nothing is deleted until you confirm."
        default:
            return "Find duplicate, outdated, or contradicted memories. Nothing is deleted without your approval."
        }
    }
}

/// Round close button shared by the side panels.
struct PanelCloseButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.callout.weight(.semibold))
                .foregroundStyle(.secondary)
                .frame(width: 26, height: 26)
                .glassSurfaceInteractive(cornerRadius: 999)
        }
        .buttonStyle(.plain)
        .keyboardShortcut(.cancelAction)
        .accessibilityLabel("Close")
    }
}

// MARK: - Overview (scan + start)

@MainActor
private struct HygieneOverview: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var hygiene: HygieneModel
    @State private var sliderValue: Double = 0.88

    var body: some View {
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if !model.hygieneIsReady {
                        InferenceReadinessAlert(blockedFeature: "Analysis needs an AI provider. Scanning memory text runs locally without one.")
                    }
                    if !hygiene.canScan {
                        migrateNotice
                    }
                    if hygiene.lastReportOpenCount > 0 {
                        lastReportCard
                    }
                    scanCard
                    if let scan = hygiene.scan, !scan.clusters.isEmpty {
                        groupPreview(scan)
                    }
                    if let error = hygiene.error {
                        ErrorText(error)
                    }
                }
                .padding(20)
                .frame(maxWidth: 760, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            Divider()
            footer
        }
        .onAppear { sliderValue = hygiene.threshold ?? 0.88 }
        .onChange(of: hygiene.threshold) { value in
            if let value { sliderValue = value }
        }
    }

    private var migrateNotice: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: "arrow.triangle.2.circlepath").font(.title3).foregroundStyle(Brand.gold)
            VStack(alignment: .leading, spacing: 6) {
                Text("Update the text index before scanning").font(.callout.bold())
                Text("Duplicate scans need a compatible text index. Migrate the library in Storage & appearance, then scan again. Your memories and attached files are kept.")
                    .font(.callout).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Button("Open Storage & appearance") { model.openActivity(.embedding) }
                    .brandSecondary()
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassSurface(cornerRadius: Metric.radiusCard, tint: Brand.gold)
    }

    private var lastReportCard: some View {
        HStack(spacing: 12) {
            Image(systemName: "list.bullet.rectangle").font(.title3).foregroundStyle(Brand.sage)
            VStack(alignment: .leading, spacing: 2) {
                Text("Last analysis · \(hygiene.lastReportOpenCount) groups available to review")
                    .font(.callout.bold())
                if let judgedAt = hygiene.envelope?.report?.judgedAt {
                    Text("Analyzed \(Format.relative(judgedAt))" + (hygiene.envelope?.report?.model.map { " with \($0)" } ?? ""))
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            Button("Resume Review") { hygiene.openLastReport() }
                .brandSecondary()
                .disabled(hygiene.busy)
        }
        .padding(12)
        .glassSurface(cornerRadius: Metric.radiusCard, tint: Brand.sage)
    }

    private var scanCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline) {
                Text("Similar memories").font(.headline)
                Spacer()
                if hygiene.scanning {
                    ProgressView().controlSize(.small)
                    Text("Scanning…").font(.caption).foregroundStyle(.secondary)
                }
            }
            if let scan = hygiene.scan {
                HStack(spacing: 22) {
                    StatBlock(value: "\(scan.clusters.count)", label: scan.clusters.count == 1 ? "group" : "groups", tint: Brand.gold)
                    StatBlock(value: "\(Set(scan.clusters.flatMap { $0.members.map(\.memoryId) }).count)", label: "memories involved")
                    StatBlock(value: "\(scan.memoryCount)", label: "memories scanned")
                    if scan.dismissedCount > 0 {
                        StatBlock(value: "\(scan.dismissedCount)", label: "kept earlier")
                    }
                }
            } else if !hygiene.scanning {
                Text(hygiene.canScan ? "Scan to find groups of similar memories. It runs locally and costs nothing." : "Scanning is available after migration.")
                    .font(.callout).foregroundStyle(.secondary)
            }
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text("Match strictness").font(.callout)
                    Spacer()
                    Text("\(Int((sliderValue * 100).rounded()))% similar or more")
                        .font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                }
                Slider(value: $sliderValue, in: 0.80...0.98) { editing in
                    guard !editing else { return }
                    sliderValue = (sliderValue * 100).rounded() / 100
                    hygiene.threshold = sliderValue
                    Task { await hygiene.runScan() }
                }
                .disabled(!hygiene.canScan || hygiene.scanning || hygiene.busy)
                HStack {
                    Text("Looser — more groups").font(.caption2).foregroundStyle(.secondary)
                    Spacer()
                    Text("Stricter — near-identical only").font(.caption2).foregroundStyle(.secondary)
                }
            }
        }
        .padding(14)
        .glassSurface(cornerRadius: Metric.radiusCard)
    }

    private func groupPreview(_ scan: HygieneScanSummary) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Largest groups").font(.headline)
            let top = scan.clusters.sorted { ($0.members.count, $0.similarity) > ($1.members.count, $1.similarity) }.prefix(6)
            ForEach(Array(top)) { cluster in
                HStack(spacing: 10) {
                    Text("\(cluster.members.count)")
                        .font(.caption.monospacedDigit().bold())
                        .frame(width: 22, height: 22)
                        .background(Brand.gold.opacity(0.18), in: Circle())
                    Text(cluster.newestMember?.displayTitle ?? "Untitled memory")
                        .lineLimit(1).truncationMode(.tail)
                    Spacer()
                    Text(Format.percent(cluster.similarity))
                        .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
                .font(.callout)
            }
            if scan.clusters.count > top.count {
                Text("+ \(scan.clusters.count - top.count) more groups")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private var footer: some View {
        HStack(spacing: 12) {
            if let scan = hygiene.scan, !scan.clusters.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                    CostLine(estimates: scan.estimates, inputTokens: scan.estimatedInputTokens, outputTokens: scan.estimatedOutputTokens)
                    if model.inferenceReadiness?.isOpenRouter == true {
                        Text("Analysis sends these memories’ text to OpenRouter.").font(.caption).foregroundStyle(.secondary)
                    }
                }
            } else if let scan = hygiene.scan, scan.clusters.isEmpty {
                Label("No similar memories at this strictness. Your memories look tidy.", systemImage: "checkmark.circle")
                    .foregroundStyle(Brand.sage)
                    .font(.callout)
            }
            Spacer()
            Button {
                Task { await hygiene.runScan() }
            } label: {
                Text(hygiene.scan == nil ? "Scan" : "Rescan")
            }
            .disabled(hygiene.scanning || hygiene.busy || !hygiene.canScan)
            Button {
                Task { await hygiene.startAnalysis() }
            } label: {
                let count = hygiene.scan?.clusters.count ?? 0
                Text("Analyze \(count) \(count == 1 ? "Group" : "Groups")")
            }
            .brandPrimary()
            .keyboardShortcut(.defaultAction)
            .disabled(hygiene.busy || hygiene.scanning || (hygiene.scan?.clusters.isEmpty ?? true) || !model.hygieneIsReady)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
    }
}

// MARK: - Running

@MainActor
private struct HygieneRunning: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var hygiene: HygieneModel

    var body: some View {
        let status = model.hygieneStatus
        let done = (status?.judged ?? 0) + (status?.failed ?? 0)
        let total = max(status?.total ?? 0, 1)
        let judgedSoFar = hygiene.envelope?.report?.clusters.filter { $0.findings != nil }.count ?? 0
        let cancelling = model.activities[.hygiene]?.phase == .cancelling
        VStack(spacing: 18) {
            Spacer()
            VStack(alignment: .leading, spacing: 12) {
                Text(cancelling ? "Cancelling…" : "Analyzing \(status?.total ?? 0) groups…")
                    .font(.title3.bold())
                ProgressView(value: Double(done), total: Double(total))
                    .tint(Brand.sage)
                HStack {
                    Text("\(status?.judged ?? 0) analyzed" + ((status?.failed ?? 0) > 0 ? " · \(status?.failed ?? 0) failed" : ""))
                    Spacer()
                    if let eta = Format.eta(startedAt: status?.startedAt, done: done, total: status?.total ?? 0) {
                        Text(eta)
                    }
                }
                .font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                Text("The AI reads each group and marks every memory keep, duplicate, outdated, or contradicted, with evidence. It runs in the background, so you can close this panel.")
                    .font(.caption).foregroundStyle(.secondary)
                HStack {
                    Button("Cancel") { model.cancelActivity(.hygiene) }
                        .disabled(cancelling)
                    Spacer()
                    Button("Review Results So Far") { hygiene.reviewWhileRunning() }
                        .brandPrimary()
                        .disabled(judgedSoFar == 0)
                }
            }
            .padding(20)
            .frame(maxWidth: 520)
            .glassSurface(cornerRadius: Metric.radiusPanel)
            if let error = hygiene.error { ErrorText(error).frame(maxWidth: 520) }
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(20)
    }
}

// MARK: - Review

@MainActor
private struct HygieneReview: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var hygiene: HygieneModel
    @State private var confirmDelete = false
    @State private var confirmKeepAll = false
    @State private var deletion = Set<String>()
    @State private var deletionGroups = 0
    @State private var keptGroups: [HygieneCluster] = []

    var body: some View {
        VStack(spacing: 0) {
            if hygiene.isRunning {
                runningStrip
            }
            if hygiene.clusters.isEmpty {
                emptyState
            } else {
                HStack(spacing: 0) {
                    sidebar
                        .frame(width: 300)
                    Divider()
                    detail
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            Divider()
            bottomBar
        }
        .confirmationDialog(
            "Delete \(deletion.count) \(deletion.count == 1 ? "memory" : "memories")?",
            isPresented: $confirmDelete,
            titleVisibility: .visible
        ) {
            Button("Delete \(deletion.count)", role: .destructive) {
                Task { [deletion] in await hygiene.deleteConfirmed(deletion) }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("From \(deletionGroups) \(deletionGroups == 1 ? "group" : "groups"). This can't be undone; export first if you want a backup.")
        }
        .confirmationDialog(
            "Keep all \(keptGroups.count) groups?",
            isPresented: $confirmKeepAll,
            titleVisibility: .visible
        ) {
            Button("Keep All \(keptGroups.count)") {
                Task { [keptGroups] in await hygiene.keepAll(keptGroups) }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Every memory in these groups stays, and future scans won't show these groups again.")
        }
    }

    private var runningStrip: some View {
        let status = model.hygieneStatus
        return HStack(spacing: 10) {
            ProgressView(value: Double((status?.judged ?? 0) + (status?.failed ?? 0)), total: Double(max(status?.total ?? 1, 1)))
                .frame(width: 140)
                .tint(Brand.sage)
            Text("Still analyzing — \(status?.judged ?? 0) of \(status?.total ?? 0) done. New groups appear here as they finish.")
                .font(.caption).foregroundStyle(.secondary)
            Spacer()
            Button("Cancel") { model.cancelActivity(.hygiene) }
                .controlSize(.small)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Brand.sage.opacity(0.08))
    }

    private var emptyState: some View {
        VStack(spacing: 12) {
            Image(systemName: "checkmark.seal.fill").font(.system(size: 46)).foregroundStyle(Brand.sage)
            Text("All groups reviewed").font(.title3.bold())
            Text(summaryLine).font(.callout).foregroundStyle(.secondary)
            Button("Done") { model.showHygiene = false }.brandPrimary()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var summaryLine: String {
        var parts: [String] = []
        if hygiene.deletedThisSession > 0 { parts.append("\(hygiene.deletedThisSession) deleted") }
        if hygiene.dismissedThisSession > 0 { parts.append("\(hygiene.dismissedThisSession) groups kept") }
        return parts.isEmpty ? "Nothing left to decide." : parts.joined(separator: " · ")
    }

    // MARK: Sidebar

    private var sidebar: some View {
        VStack(spacing: 0) {
            VStack(spacing: 8) {
                bucketPicker
                TextField("Filter groups", text: $hygiene.search)
                    .textFieldStyle(.roundedBorder)
            }
            .padding(10)
            if hygiene.visibleClusters.isEmpty {
                Text(hygiene.search.isEmpty ? "Nothing here." : "No groups match.")
                    .font(.callout).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(selection: $hygiene.focusedClusterId) {
                    ForEach(hygiene.visibleClusters) { cluster in
                        ClusterRow(cluster: cluster)
                            .tag(cluster.clusterId)
                    }
                }
                .listStyle(.sidebar)
                .scrollContentBackground(.hidden)
            }
            bucketActions
        }
    }

    private var bucketPicker: some View {
        let buckets = HygieneModel.Bucket.allCases.filter { $0 == .suggested || hygiene.count($0) > 0 }
        return Picker("", selection: Binding(get: { hygiene.bucket }, set: { hygiene.setBucket($0) })) {
            ForEach(buckets) { bucket in
                Text("\(bucket.label) \(hygiene.count(bucket))").tag(bucket)
            }
        }
        .labelsHidden()
        .pickerStyle(.menu)
    }

    @ViewBuilder
    private var bucketActions: some View {
        let visible = hygiene.visibleClusters
        if !visible.isEmpty {
            VStack(spacing: 6) {
                switch hygiene.bucket {
                case .suggested:
                    Button("Accept All \(visible.count) Suggestions") { hygiene.selectVisibleSuggestions() }
                        .frame(maxWidth: .infinity)
                case .keepAll:
                    Button("Keep All \(visible.count) Groups…") { keptGroups = visible; confirmKeepAll = true }
                        .help("Nothing to delete in these groups. Keep them and stop showing them in future scans.")
                case .failed, .unjudged:
                    Button(hygiene.bucket == .failed ? "Retry \(visible.count) Failed Groups" : "Analyze \(visible.count) Groups") {
                        Task { await hygiene.startAnalysis(clusterIds: visible.map(\.clusterId)) }
                    }
                    .disabled(hygiene.isRunning || !model.hygieneIsReady)
                }
            }
            .controlSize(.small)
            .padding(10)
        }
    }

    // MARK: Detail

    @ViewBuilder
    private var detail: some View {
        if let cluster = hygiene.focusedCluster {
            ClusterDetail(cluster: cluster)
                .id(cluster.clusterId)
        } else {
            Text("Select a group").foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    // MARK: Bottom bar

    private var bottomBar: some View {
        let selected = hygiene.visibleSelection
        let groups = hygiene.visibleClusters.filter { hygiene.selectedCount(in: $0) > 0 }.count
        return HStack(spacing: 12) {
            if let progress = hygiene.applyProgress {
                ProgressView(value: Double(progress.done), total: Double(max(progress.total, 1)))
                    .frame(maxWidth: 260)
                Text("Deleting \(progress.done) of \(progress.total)…")
                    .font(.callout.monospacedDigit()).foregroundStyle(.secondary)
                Spacer()
            } else {
                selectionMenu
                VStack(alignment: .leading, spacing: 1) {
                    Text(selected.isEmpty ? "Nothing selected here" : "\(selected.count) to delete")
                        .font(.callout.bold())
                        .foregroundStyle(selected.isEmpty ? Color.secondary : Brand.terracotta)
                    if !selected.isEmpty {
                        Text("from \(groups) visible \(groups == 1 ? "group" : "groups")")
                            .font(.caption).foregroundStyle(.secondary)
                    } else if !summaryLine.isEmpty && (hygiene.deletedThisSession + hygiene.dismissedThisSession) > 0 {
                        Text(summaryLine).font(.caption).foregroundStyle(.secondary)
                    }
                }
                if let error = hygiene.error {
                    ErrorText(error).lineLimit(2)
                }
                Spacer()
                Button(role: .destructive) {
                    deletion = selected
                    deletionGroups = groups
                    confirmDelete = true
                } label: {
                    Label("Delete \(selected.count)", systemImage: "trash")
                }
                .keyboardShortcut(.delete, modifiers: .command)
                .disabled(hygiene.busy || selected.isEmpty)
                .help("Delete selected memories from the groups shown (⌘⌫)")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private var selectionMenu: some View {
        Menu {
            Button("Select All Shown Suggestions") { hygiene.selectVisibleSuggestions() }
            Button("Select High-Confidence Only") { hygiene.selectVisibleSuggestions(highConfidenceOnly: true) }
            Divider()
            Button("Clear Shown Selection") { hygiene.clearVisibleSelection() }
                .disabled(hygiene.visibleSelection.isEmpty)
        } label: {
            Label("Select", systemImage: "checklist")
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
        .disabled(hygiene.bucket != .suggested || hygiene.visibleClusters.isEmpty)
    }
}

// MARK: - Cluster row

@MainActor
private struct ClusterRow: View {
    @EnvironmentObject var hygiene: HygieneModel
    let cluster: HygieneCluster

    var body: some View {
        let marked = hygiene.selectedCount(in: cluster)
        let suggested = hygiene.suggestedIds(in: cluster).count
        HStack(alignment: .top, spacing: 8) {
            Button {
                hygiene.toggleCluster(cluster)
            } label: {
                Image(systemName: marked == 0 ? "circle" : (marked >= max(suggested, 1) ? "checkmark.circle.fill" : "circle.lefthalf.filled"))
                    .foregroundStyle(marked == 0 ? Color.secondary : Brand.terracotta)
                    .font(.body)
            }
            .buttonStyle(.plain)
            .help(marked == 0 ? "Mark the suggested memories for deletion" : "Unmark this group")
            VStack(alignment: .leading, spacing: 3) {
                Text(hygiene.keeper(of: cluster)?.displayTitle ?? "Untitled memory")
                    .font(.callout.weight(.medium))
                    .lineLimit(2)
                HStack(spacing: 6) {
                    Text("\(cluster.members.count) memories")
                    if marked > 0 {
                        Text("· \(marked) to delete").foregroundStyle(Brand.terracotta)
                    } else if let summary = verdictSummary {
                        Text("· \(summary)")
                    }
                }
                .font(.caption).foregroundStyle(.secondary)
                .lineLimit(1)
            }
            Spacer(minLength: 0)
            Text(Format.percent(cluster.similarity))
                .font(.caption2.monospacedDigit()).foregroundStyle(.tertiary)
        }
        .padding(.vertical, 3)
    }

    private var verdictSummary: String? {
        guard let findings = cluster.findings else { return cluster.error == nil ? "not analyzed" : "failed" }
        let counts = Dictionary(grouping: findings.filter { !$0.isKeep }, by: \.verdict).mapValues(\.count)
        guard !counts.isEmpty else { return "all keep" }
        return counts.sorted { $0.key < $1.key }.map { "\($0.value) \(VerdictStyle.label($0.key).lowercased())" }.joined(separator: ", ")
    }
}

// MARK: - Cluster detail

@MainActor
private struct ClusterDetail: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var hygiene: HygieneModel
    let cluster: HygieneCluster

    var body: some View {
        VStack(spacing: 0) {
            actionBar
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let error = cluster.error {
                        ErrorText("Analysis failed: \(error)")
                    }
                    ForEach(cluster.members.sorted { $0.updatedAt > $1.updatedAt }) { member in
                        MemberCard(cluster: cluster, member: member)
                    }
                }
                .padding(16)
            }
        }
        .task(id: cluster.clusterId) { await hygiene.loadBodies(for: cluster) }
    }

    private var actionBar: some View {
        let suggested = hygiene.suggestedIds(in: cluster)
        return HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                Text("\(cluster.members.count) similar memories").font(.headline)
                Text("\(Format.percent(cluster.similarity)) similar" + positionText)
                    .font(.caption).foregroundStyle(.secondary)
            }
            Spacer()
            Button {
                hygiene.moveFocus(by: -1)
            } label: { Image(systemName: "chevron.up") }
            .keyboardShortcut(.upArrow, modifiers: .command)
            .help("Previous group (⌘↑)")
            Button {
                hygiene.moveFocus(by: 1)
            } label: { Image(systemName: "chevron.down") }
            .keyboardShortcut(.downArrow, modifiers: .command)
            .help("Next group (⌘↓)")
            Button("Keep All") {
                Task { await hygiene.keepAll([cluster]) }
            }
            .keyboardShortcut("k", modifiers: .command)
            .help("Keep every memory in this group and stop showing it (⌘K)")
            .disabled(hygiene.busy)
            if !suggested.isEmpty {
                Button {
                    hygiene.clearSelection(in: cluster)
                    hygiene.acceptSuggestion(cluster)
                    hygiene.moveFocus(by: 1)
                } label: {
                    Text("Accept & Next")
                }
                .brandPrimary()
                .keyboardShortcut(.return, modifiers: .command)
                .help("Mark the AI's suggestions in this group for deletion and go to the next group (⌘↩)")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private var positionText: String {
        let list = hygiene.visibleClusters
        guard let index = list.firstIndex(where: { $0.clusterId == cluster.clusterId }) else { return "" }
        return " · group \(index + 1) of \(list.count)"
    }
}

@MainActor
private struct MemberCard: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var hygiene: HygieneModel
    let cluster: HygieneCluster
    let member: HygieneClusterMember
    @State private var expanded = false

    var body: some View {
        let finding = cluster.finding(for: member.memoryId)
        let marked = hygiene.selected.contains(member.memoryId)
        let isKeeper = hygiene.keeper(of: cluster)?.memoryId == member.memoryId
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                if hygiene.suggestedIds(in: cluster).contains(member.memoryId) {
                    Picker("Action for \(member.displayTitle)", selection: Binding(
                        get: { marked },
                        set: { hygiene.setDelete($0, member: member.memoryId, in: cluster) }
                    )) {
                        Text("Keep").tag(false)
                        Text("Delete").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .frame(width: 130)
                } else {
                    Image(systemName: "lock.fill").foregroundStyle(.secondary).accessibilityLabel("Protected from deletion")
                }
                if let finding {
                    VerdictBadge(verdict: finding.verdict, confidence: finding.confidence)
                } else if isKeeper {
                    VerdictBadge(verdict: "keep", confidence: nil)
                }
                Spacer()
                Text(Format.relative(member.updatedAt))
                    .font(.caption).foregroundStyle(.secondary)
                    .help(Format.date(member.updatedAt))
                Button {
                    Task { await model.openMemory(member.memoryId) }
                } label: {
                    Image(systemName: "arrow.up.forward.square")
                }
                .buttonStyle(.borderless)
                .help("Open this memory in the editor")
            }
            Text(member.displayTitle)
                .font(.body.weight(.semibold))
                .textSelection(.enabled)
            if let count = member.attachmentCount, count > 0 {
                Label("Protected: analysis compares text, not the \(count == 1 ? "attached file" : "\(count) attached files").", systemImage: "paperclip")
                    .font(.caption).foregroundStyle(.secondary)
            } else if member.attachmentCount == nil {
                Text("Older analysis: scan and analyze again to check for attachments before deleting.")
                    .font(.caption).foregroundStyle(.secondary)
            } else if let reason = finding?.bulkDeleteBlock {
                Text("Protected: \(reason)").font(.caption).foregroundStyle(.secondary)
            }
            Text(bodyText)
                .font(.callout)
                .foregroundStyle(.primary.opacity(0.85))
                .lineLimit(expanded ? nil : 5)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            if (hygiene.bodies[member.memoryId]?.count ?? 0) > 400 {
                Button(expanded ? "Show less" : "Show more") { expanded.toggle() }
                    .buttonStyle(.link)
                    .font(.caption)
            }
            if let evidence = finding?.evidence, !evidence.isEmpty {
                Label {
                    Text(evidence).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                } icon: {
                    Image(systemName: "quote.opening")
                }
                .font(.caption.italic())
                .foregroundStyle(.secondary)
            }
            if let supersededBy = finding?.supersededBy,
               let covering = cluster.members.first(where: { $0.memoryId == supersededBy }) {
                Label("Covered by “\(covering.displayTitle)”", systemImage: "arrow.turn.down.right")
                    .font(.caption)
                    .foregroundStyle(Brand.gold)
                    .lineLimit(1).truncationMode(.tail)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassSurface(cornerRadius: Metric.radiusCard, tint: marked ? Brand.terracotta : nil)
        .overlay(
            RoundedRectangle(cornerRadius: Metric.radiusCard, style: .continuous)
                .strokeBorder(marked ? Brand.terracotta.opacity(0.7) : .clear, lineWidth: 1.5)
        )
        .opacity(marked ? 0.78 : 1)
    }

    private var bodyText: String {
        if let body = hygiene.bodies[member.memoryId] { return body.isEmpty ? "No text in this memory." : body }
        if let preview = member.preview, !preview.isEmpty { return preview }
        return "Loading…"
    }
}

// MARK: - Shared bits

struct VerdictBadge: View {
    let verdict: String
    let confidence: String?

    var body: some View {
        HStack(spacing: 4) {
            Text(VerdictStyle.label(verdict))
            if let confidence, verdict != "keep" {
                Text("· \(confidence)").opacity(0.8)
            }
        }
        .font(.caption2.weight(.semibold))
        .padding(.horizontal, 7).padding(.vertical, 3)
        .foregroundStyle(VerdictStyle.color(verdict))
        .background(VerdictStyle.color(verdict).opacity(0.16), in: Capsule())
        .help(VerdictStyle.help(verdict))
    }
}

enum VerdictStyle {
    static func label(_ verdict: String) -> String {
        switch verdict {
        case "keep": return "Keep"
        case "duplicate": return "Duplicate"
        case "superseded": return "Outdated"
        case "contradicted": return "Contradicted"
        default: return verdict.capitalized
        }
    }

    static func color(_ verdict: String) -> Color {
        switch verdict {
        case "keep": return Brand.sage
        case "superseded": return Brand.gold
        case "contradicted": return Brand.terracotta
        default: return .secondary
        }
    }

    static func help(_ verdict: String) -> String {
        switch verdict {
        case "keep": return "The AI suggests keeping this memory."
        case "duplicate": return "Another memory in the group already says everything this one does."
        case "superseded": return "A newer memory covers the same subject with updated information."
        case "contradicted": return "A newer memory states conflicting facts. Check before deleting."
        default: return verdict
        }
    }
}

struct StatBlock: View {
    let value: String
    let label: String
    var tint: Color? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(value).font(.title2.bold().monospacedDigit()).foregroundStyle(tint ?? .primary)
            Text(label).font(.caption).foregroundStyle(.secondary)
        }
    }
}

struct ErrorText: View {
    let text: String
    init(_ text: String) { self.text = text }

    var body: some View {
        Label {
            Text(text).textSelection(.enabled)
        } icon: {
            Image(systemName: "exclamationmark.triangle.fill")
        }
        .font(.callout)
        .foregroundStyle(Brand.terracotta)
    }
}

/// Small formatting helpers shared by the ingest and hygiene panels.
enum Format {
    static func percent(_ value: Double) -> String {
        String(format: "%.0f%%", value * 100)
    }

    static func tokens(_ tokens: Int) -> String {
        if tokens >= 1_000_000 { return String(format: "%.1fM", Double(tokens) / 1_000_000) }
        if tokens >= 1_000 { return String(format: "%.0fk", Double(tokens) / 1_000) }
        return "\(tokens)"
    }

    static func usd(_ value: Double) -> String {
        if value > 0 && value < 0.01 { return "<$0.01" }
        return String(format: "$%.2f", value)
    }

    static func date(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(date: .abbreviated, time: .shortened)
    }

    private static let relativeFormatter: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .short
        return f
    }()

    static func relative(_ ms: Double) -> String {
        guard ms > 0 else { return "" }
        return relativeFormatter.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: Date())
    }

    /// "about 3 min left" from a start time and progress; nil until it's meaningful.
    static func eta(startedAt: Double?, done: Int, total: Int) -> String? {
        guard let startedAt, done >= 2, total > done else { return nil }
        let elapsed = Date().timeIntervalSince1970 - startedAt / 1000
        guard elapsed > 5 else { return nil }
        let remaining = elapsed / Double(done) * Double(total - done)
        if remaining < 60 { return "under a minute left" }
        if remaining < 3600 { return "about \(Int((remaining / 60).rounded())) min left" }
        return String(format: "about %.1f h left", remaining / 3600)
    }
}

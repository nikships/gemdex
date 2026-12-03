import SwiftUI
import AppKit

/// Ingest coding-agent sessions as memories. The scan runs as soon as the
/// panel opens; every new session is a row in a sortable, filterable table
/// with bulk picks (time window, project, search, "select all shown"), and
/// the footer prices exactly what's picked. Digests are written by the
/// selected AI provider behind the sidecar's `/ingest/*` routes.
@MainActor
struct IngestView: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var ingest: IngestModel
    var isEmbedded: Bool = true

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Divider()
            switch ingest.phase {
            case .loading:
                ProgressView("Loading sources…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            case .pick:
                IngestPicker()
            case .running, .finished:
                IngestProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task { await ingest.open() }
        .onChange(of: model.ingestStatus?.state) { _ in ingest.syncWithActivity() }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            Image(systemName: "tray.and.arrow.down")
                .font(.title2)
                .foregroundStyle(Brand.gold)
            VStack(alignment: .leading, spacing: 2) {
                Text("Ingest chat history").font(.title3.bold())
                Text("Turn coding-agent sessions into memories: one digest per session, linked to its transcript.")
                    .font(.callout).foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer()
            Button { model.openSettings(.automatic) } label: {
                Label(model.autoIngest?.enabled == true ? "Auto-ingest on" : "Auto-ingest…", systemImage: "clock.arrow.circlepath")
            }.controlSize(.small)
            PanelCloseButton { model.showIngest = false }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 14)
    }
}

// MARK: - Picking sessions

@MainActor
private struct IngestPicker: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var ingest: IngestModel
    @State private var rowSelection = Set<String>()

    var body: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 12) {
                if !model.ingestionIsReady {
                    InferenceReadinessAlert(blockedFeature: "Ingestion is disabled until an AI provider is ready. You can still browse and pick sessions.")
                }
                sourcesBar
                scanSummary
                if !ingest.sessions.isEmpty {
                    filterBar
                }
                if let error = ingest.error {
                    ErrorText(error)
                }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)

            if ingest.sessions.isEmpty {
                emptyState
            } else if ingest.visibleSessions.isEmpty {
                VStack(spacing: 8) {
                    Text("No sessions match these filters.").foregroundStyle(.secondary)
                    Button("Show All Sessions") { ingest.search = ""; ingest.project = nil; ingest.window = .all }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                // A Table reports its full content height as ideal height;
                // without a flexible frame 3,000 rows push the header and
                // footer off-screen.
                table
                    .frame(minHeight: 120, maxHeight: .infinity)
                    .layoutPriority(-1)
            }
            Divider()
            footer
        }
    }

    // MARK: Sources

    private var sourcesBar: some View {
        HStack(spacing: 8) {
            if let sources = ingest.sources {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { sourceChips(sources) }.fixedSize()
                    Menu("Sources (\(ingest.selectedPresets.count + ingest.selectedCustom.count))") {
                        ForEach(sources.presets.filter(\.exists)) { preset in
                            Toggle(IngestModel.sourceLabel(preset.source), isOn: Binding(
                                get: { ingest.selectedPresets.contains(preset.source) },
                                set: { _ in ingest.toggleSource(preset: preset.source) }))
                        }
                        ForEach(sources.customFolders) { folder in
                            Toggle(folder.path, isOn: Binding(get: { ingest.selectedCustom.contains(folder.path) }, set: { _ in ingest.toggleSource(custom: folder.path) }))
                        }
                        if !sources.customFolders.isEmpty {
                            Menu("Remove a Folder") {
                                ForEach(sources.customFolders) { folder in
                                    Button(folder.path) { Task { await ingest.removeFolder(folder.path) } }
                                }
                            }
                        }
                    }.fixedSize()
                }
            }
            Button { addFolder() } label: { Label("Folder", systemImage: "plus") }
                .controlSize(.small)
                .help("Add a folder of .jsonl session transcripts")
            Spacer()
            if ingest.scanning {
                ProgressView().controlSize(.small)
                Text(ingest.scan == nil ? "Reading \(ingest.selectedSessionCount.formatted()) sessions…" : "Rescanning…")
                    .font(.caption).foregroundStyle(.secondary)
                    .help("The first scan reads every transcript; later scans only read new or changed files.")
            } else {
                Button { Task { await ingest.runScan() } } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Rescan session folders")
                    .help("Scan again")
                    .disabled(!ingest.hasSourceSelection)
            }
        }
    }

    @ViewBuilder private func sourceChips(_ sources: IngestSources) -> some View {
        ForEach(sources.presets.filter(\.exists)) { preset in
            SourceChip(
                title: IngestModel.sourceLabel(preset.source),
                count: preset.sessionCount,
                isOn: ingest.selectedPresets.contains(preset.source),
                help: preset.path
            ) { ingest.toggleSource(preset: preset.source) }
        }
        ForEach(sources.customFolders) { folder in
            SourceChip(
                title: IngestModel.sourceLabel("custom", path: folder.path),
                count: folder.exists ? folder.sessionCount : nil,
                isOn: ingest.selectedCustom.contains(folder.path),
                help: folder.exists ? folder.path : "\(folder.path) (not found)",
                onRemove: { Task { await ingest.removeFolder(folder.path) } }
            ) { ingest.toggleSource(custom: folder.path) }
        }
    }

    @ViewBuilder
    private var scanSummary: some View {
        if let scan = ingest.scan {
            let already = scan.buckets.upToDate.count + scan.buckets.changedFiles.count
            let tooShort = scan.skippedTrivialFiles?.count ?? 0
            HStack(spacing: 6) {
                Text("\(scan.pendingCount) new").bold()
                Text("·  \(already) already ingested")
                if tooShort > 0 { Text("·  \(tooShort) too short to digest") }
                if !scan.buckets.skippedActive.isEmpty { Text("·  \(scan.buckets.skippedActive.count) still active") }
            }
            .font(.callout)
            .foregroundStyle(.secondary)
            .help("Gemdex digests each session once. Sessions active in the last 10 minutes wait for the next scan.")
        }
    }

    private var filterBar: some View {
        HStack(spacing: 10) {
            Picker("", selection: $ingest.window) {
                ForEach(IngestModel.Window.allCases) { window in
                    Text(window.label).tag(window)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .fixedSize()
            Menu {
                Button("All projects") { ingest.project = nil }
                Divider()
                ForEach(ingest.projects, id: \.name) { entry in
                    Button("\(entry.name)  (\(entry.count))") { ingest.project = entry.name }
                }
            } label: {
                Label(ingest.project ?? "All projects", systemImage: "folder").lineLimit(1)
            }
            .menuStyle(.borderlessButton)
            .frame(maxWidth: 130)
            TextField("Search sessions", text: $ingest.search)
                .textFieldStyle(.roundedBorder)
                .frame(minWidth: 140, maxWidth: 260)
            Spacer()
            Button(ingest.allVisibleIncluded ? "Deselect \(ingest.visibleSessions.count) Shown" : "Select \(ingest.visibleSessions.count) Shown") {
                ingest.includeVisible(!ingest.allVisibleIncluded)
            }
            .disabled(ingest.visibleSessions.isEmpty)
            if !ingest.included.isEmpty {
                Button("Clear") { ingest.clearIncluded() }
            }
        }
        .controlSize(.small)
    }

    // MARK: Table

    private var table: some View {
        Table(ingest.visibleSessions, selection: $rowSelection, sortOrder: $ingest.sortOrder) {
            TableColumn("") { session in
                Toggle("Include \(session.displayTitle)", isOn: Binding(
                    get: { ingest.included.contains(session.filePath) },
                    set: { _ in ingest.toggle(session) }
                ))
                .toggleStyle(.checkbox)
                .labelsHidden()
            }
            .width(22)
            TableColumn("Session", value: \.displayTitle) { session in
                VStack(alignment: .leading, spacing: 1) {
                    Text(session.displayTitle).lineLimit(1).truncationMode(.tail)
                    if let branch = session.gitBranch, !branch.isEmpty {
                        Text(branch).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                }
                .help(session.filePath)
            }
            TableColumn("Project", value: \.project) { session in
                Text(session.project).foregroundStyle(.secondary).lineLimit(1)
                    .help(session.cwd ?? "")
            }
            .width(min: 80, ideal: 120, max: 200)
            TableColumn("Source", value: \.source) { session in
                Text(IngestModel.sourceLabel(session.source)).foregroundStyle(.secondary).lineLimit(1)
            }
            .width(min: 84, ideal: 90, max: 120)
            TableColumn("Last active", value: \.lastActive) { session in
                Text(Format.relative(session.lastActive)).foregroundStyle(.secondary)
                    .help(Format.date(session.lastActive))
            }
            .width(min: 90, ideal: 96, max: 120)
            TableColumn("Turns", value: \.turns) { session in
                Text(session.turnCount.map(String.init) ?? "—").monospacedDigit().foregroundStyle(.secondary)
            }
            .width(min: 40, ideal: 48, max: 64)
            TableColumn("Size", value: \.tokens) { session in
                Text(Format.tokens(session.tokens)).monospacedDigit().foregroundStyle(.secondary)
                    .help("≈ \(session.tokens) input tokens")
            }
            .width(min: 44, ideal: 54, max: 70)
        }
        .contextMenu(forSelectionType: String.self) { paths in
            if !paths.isEmpty {
                Button("Select \(paths.count == 1 ? "Session" : "\(paths.count) Sessions")") { ingest.set(paths, included: true) }
                Button("Deselect \(paths.count == 1 ? "Session" : "\(paths.count) Sessions")") { ingest.set(paths, included: false) }
                if paths.count == 1, let path = paths.first {
                    Divider()
                    Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
                }
            }
        } primaryAction: { paths in
            // Double-click / Return toggles the highlighted rows.
            let allOn = paths.allSatisfy { ingest.included.contains($0) }
            ingest.set(paths, included: !allOn)
        }
    }

    private var emptyState: some View {
        VStack(spacing: 10) {
            if ingest.scanning {
                ProgressView()
                Text("Looking for new sessions…").foregroundStyle(.secondary)
            } else if !ingest.hasSourceSelection {
                Text("Pick a source above to look for sessions.").foregroundStyle(.secondary)
            } else if ingest.scan?.sessions != nil {
                Image(systemName: "checkmark.circle").font(.system(size: 36)).foregroundStyle(Brand.sage)
                Text("No new sessions ready to ingest in these sources.").foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Footer

    private var footer: some View {
        let count = ingest.includedSessions.count
        return HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 1) {
                Text(count == 0 ? "No sessions selected" : "\(count) selected from the current view")
                    .font(.callout.bold())
                if count > 0 {
                    Text(costText).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                } else if !rowSelection.isEmpty {
                    Text("Double-click rows (or right-click) to select them").font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer()
            Button {
                Task { await ingest.start() }
            } label: {
                Text(count == 0 ? "Ingest" : "Ingest \(count) \(count == 1 ? "Session" : "Sessions")")
            }
            .brandPrimary()
            .keyboardShortcut(.defaultAction)
            .disabled(ingest.scanning || ingest.busy || count == 0 || !model.ingestionIsReady || ingest.isRunning)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
    }

    private var costText: String {
        var parts = ["≈ \(Format.tokens(ingest.includedTokens)) tokens"]
        if let usd = ingest.includedCostUsd {
            parts.append("≈ \(Format.usd(usd))" + (ingest.modelLabel.map { " with \($0)" } ?? ""))
        }
        if model.inferenceReadiness?.isOpenRouter == true { parts.append("Session text goes to OpenRouter") }
        return parts.joined(separator: " · ")
    }

    private func addFolder() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.message = "Choose a folder containing .jsonl session transcripts"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        Task { await ingest.addFolder(url.path) }
    }
}

/// Toggleable source pill with its session count.
private struct SourceChip: View {
    let title: String
    let count: Int?
    let isOn: Bool
    var help: String = ""
    var onRemove: (() -> Void)? = nil
    let action: () -> Void

    var body: some View {
        HStack(spacing: 6) {
            Button(action: action) {
                HStack(spacing: 6) {
                    Image(systemName: isOn ? "checkmark.circle.fill" : "circle")
                        .foregroundStyle(isOn ? Brand.gold : Color.secondary)
                    Text(title).font(.callout.weight(.medium))
                    if let count {
                        Text(count.formatted()).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    }
                }
            }
            .buttonStyle(.plain)
            if let onRemove {
                Button(action: onRemove) {
                    Image(systemName: "xmark").font(.caption2.weight(.bold)).foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .help("Remove this folder")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .glassSurface(cornerRadius: 999, tint: isOn ? Brand.gold : nil)
        .help(help)
    }
}

// MARK: - Running and finished

@MainActor
private struct IngestProgressView: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var ingest: IngestModel

    var body: some View {
        let status = model.ingestStatus
        let running = ingest.phase == .running
        let cancelling = model.activities[.ingest]?.phase == .cancelling
        let processed = (status?.processed ?? 0) + (status?.failed ?? 0)
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Label(headline(status: status, running: running, cancelling: cancelling), systemImage: icon(status: status, running: running))
                        .font(.title3.bold())
                        .foregroundStyle(color(status: status, running: running))
                    Spacer()
                    if running {
                        Button("Cancel") { model.cancelActivity(.ingest) }
                            .disabled(cancelling)
                    } else {
                        if !(status?.failures ?? []).isEmpty {
                            Button("Retry \(status?.failures?.count ?? 0) Failed") { Task { await ingest.retryFailed() } }
                                .disabled(ingest.busy || !model.ingestionIsReady)
                        }
                        Button("Find Duplicates") {
                            model.hygiene.backToOverview()
                            model.openActivity(.hygiene)
                        }
                            .help("Check the new memories against what you already had")
                        Button("Pick More Sessions") { ingest.backToPick() }
                            .brandPrimary()
                    }
                }
                if running {
                    ProgressView(value: Double(processed), total: Double(max(status?.total ?? 1, 1)))
                        .tint(Brand.gold)
                }
                HStack(spacing: 6) {
                    if status?.trigger == "auto" { Text("Auto-ingest ·").bold() }
                    Text("\(status?.processed ?? 0) saved")
                    if (status?.failed ?? 0) > 0 { Text("· \(status?.failed ?? 0) failed").foregroundStyle(Brand.terracotta) }
                    Text("· \(status?.total ?? 0) total")
                    if let cost = status?.costUsd, cost > 0 { Text("· \(Format.usd(cost)) spent") }
                    Spacer()
                    if running, let eta = Format.eta(startedAt: status?.startedAt, done: processed, total: status?.total ?? 0) {
                        Text(eta)
                    }
                }
                .font(.callout.monospacedDigit())
                .foregroundStyle(.secondary)
                if running {
                    Text("Runs in the background, so you can close this panel. Cancel keeps every digest already saved.")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let error = status?.error ?? ingest.error {
                    ErrorText(error)
                }
            }
            .padding(20)
            Divider()
            results(status: status)
        }
    }

    private func results(status: IngestStatus?) -> some View {
        let saved = (status?.saved ?? []).reversed()
        let failures = status?.failures ?? []
        return List {
            if !failures.isEmpty {
                Section("Failed (\(failures.count))") {
                    ForEach(failures) { failure in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(failure.title ?? (failure.filePath as NSString).lastPathComponent).lineLimit(1)
                            Text(failure.error).font(.caption).foregroundStyle(Brand.terracotta).lineLimit(2)
                                .textSelection(.enabled)
                        }
                    }
                }
            }
            Section(saved.isEmpty ? "Saved memories appear here as they finish" : "Saved (\(saved.count))") {
                ForEach(Array(saved)) { item in
                    Button {
                        Task { await model.openMemory(item.memoryId) }
                    } label: {
                        HStack {
                            Image(systemName: "checkmark.circle.fill").foregroundStyle(Brand.sage)
                            Text(item.title).lineLimit(1)
                            Spacer()
                            Image(systemName: "arrow.up.forward.square").foregroundStyle(.secondary)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Open this memory")
                }
            }
        }
        .listStyle(.inset)
        .scrollContentBackground(.hidden)
    }

    private func headline(status: IngestStatus?, running: Bool, cancelling: Bool) -> String {
        if cancelling { return "Cancelling…" }
        if running { return "Ingesting \(status?.total ?? 0) sessions…" }
        switch status?.state {
        case "cancelled": return "Ingestion cancelled"
        case "failed": return "Ingestion failed"
        default: return (status?.failed ?? 0) > 0 ? "Finished with some failures" : "Ingestion complete"
        }
    }

    private func icon(status: IngestStatus?, running: Bool) -> String {
        if running { return "arrow.triangle.2.circlepath" }
        switch status?.state {
        case "cancelled": return "xmark.circle"
        case "failed": return "exclamationmark.triangle"
        default: return (status?.failed ?? 0) > 0 ? "exclamationmark.triangle" : "checkmark.circle"
        }
    }

    private func color(status: IngestStatus?, running: Bool) -> Color {
        if running { return .primary }
        switch status?.state {
        case "cancelled": return .secondary
        case "failed": return Brand.terracotta
        default: return (status?.failed ?? 0) > 0 ? Brand.terracotta : Brand.sage
        }
    }
}

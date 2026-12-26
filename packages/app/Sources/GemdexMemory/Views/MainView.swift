import SwiftUI
import AppKit
import UniformTypeIdentifiers

/// The main manager UI: a source-list sidebar of memories plus a detail pane
/// that hosts the editor (or a placeholder). Toolbar carries New / Export /
/// Import / Storage and the backend badge.
struct MainView: View {
    @EnvironmentObject var model: AppModel
    @State private var columnVisibility: NavigationSplitViewVisibility = .all

    var body: some View {
        Group {
            if model.showIngest || model.showHygiene || model.showSettings {
                // Task panels have their own lists. Give them the window even if
                // a restored split view would otherwise keep the memory sidebar.
                DetailPane()
            } else {
                NavigationSplitView(columnVisibility: $columnVisibility) {
                    SidebarView()
                        .navigationSplitViewColumnWidth(min: 240, ideal: 300, max: 420)
                } detail: {
                    DetailPane()
                }
            }
        }
        .navigationTitle("Gemdex Memory")
        .navigationSubtitle(model.statusText)
        .toolbar { toolbarContent }
        .task {
            // /config may omit the inventory. Check once when the manager
            // opens instead of counting the entire library on every poll.
            if model.embeddingStatus?.legacyMemories == nil && !model.embeddingIsBusy {
                await model.refreshEmbeddingStatus()
            }
        }
        .alert(item: $model.importAlert) { alert in
            Alert(title: Text(alert.title), message: Text(alert.message), dismissButton: .default(Text("OK")))
        }
    }

    @ToolbarContentBuilder
    private var toolbarContent: some ToolbarContent {
        backendBadgeItem
        ToolbarItem {
            Spacer()
        }
        ToolbarItemGroup(placement: .primaryAction) {
            Button { model.openSettings() } label: {
                Label("Settings", systemImage: model.activities[.embedding]?.isActive == true
                      ? "gearshape.arrow.triangle.2.circlepath"
                      : "gearshape")
            }
            .help(model.activities[.embedding]?.isActive == true
                  ? "Local embedding job in progress"
                  : "Settings: AI provider, local model, appearance")
            Button {
                model.showIngest = true
                model.showSettings = false
                model.showHygiene = false
            } label: {
                Label(
                    model.ingestIsActive
                        ? "Ingest (active)"
                        : "Ingest Chat History",
                    systemImage: ingestToolbarIcon
                )
            }
            .help(ingestToolbarHelp)
            Button {
                model.showHygiene = true
                model.showSettings = false
                model.showIngest = false
            } label: {
                Label(
                    model.hygieneIsActive ? "Hygiene (active)" : "Memory Hygiene",
                    systemImage: hygieneToolbarIcon
                )
            }
            .help(hygieneToolbarHelp)
            Button(action: exportMemories) {
                Label("Export", systemImage: "square.and.arrow.up")
            }
            .disabled(model.exportIsActive)
            .help(model.exportIsActive ? "Export in progress — see the activity bar" : "Export all memories and attachments as JSONL")
            Button(action: importMemories) {
                Label("Import", systemImage: model.importIsActive
                      ? "square.and.arrow.down.badge.clock"
                      : "square.and.arrow.down")
            }
            .disabled(model.importIsActive)
            .help(model.importIsActive
                  ? "Import in progress — cancel from the activity bar"
                  : "Import a Gemdex export (.zip, folder, or JSONL) with its attachments")
            Button { model.openNew() } label: {
                Label("New Memory", systemImage: "plus")
            }
            .keyboardShortcut("n", modifiers: .command)
        }
    }

    private var ingestToolbarIcon: String {
        if model.ingestIsActive { return "tray.and.arrow.down.fill" }
        return model.ingestionIsReady ? "tray.and.arrow.down" : "exclamationmark.triangle.fill"
    }

    private var ingestToolbarHelp: String {
        if model.ingestIsActive {
            return "Ingestion running — open for details, or cancel from the activity bar"
        }
        return model.ingestionIsReady
            ? "Ingest new coding-agent sessions as memories"
            : "Set up an AI provider (OpenRouter key or Claude Code) to ingest sessions"
    }

    private var hygieneToolbarIcon: String {
        if model.hygieneIsActive { return "sparkles" }
        return model.hygieneIsReady ? "sparkles" : "exclamationmark.triangle.fill"
    }

    private var hygieneToolbarHelp: String {
        if model.hygieneIsActive {
            return "Hygiene analysis running — open for details, or cancel from the activity bar"
        }
        return model.hygieneIsReady
            ? "Find stale, duplicate, or contradicted memories"
            : "Find duplicates for free; analyzing them needs an AI provider"
    }

    /// The backend badge carries its own glass pill, so opt it out of the
    /// system's automatic toolbar-item glass container on macOS 26 to avoid a
    /// doubled pill. No-op on earlier SDKs/runtimes.
    @ToolbarContentBuilder
    private var backendBadgeItem: some ToolbarContent {
        #if compiler(>=6.2)
        if #available(macOS 26.0, *) {
            ToolbarItem(placement: .navigation) {
                BackendBadge()
            }
            .sharedBackgroundVisibility(.hidden)
        } else {
            ToolbarItem(placement: .navigation) {
                BackendBadge()
            }
        }
        #else
        ToolbarItem(placement: .navigation) {
            BackendBadge()
        }
        #endif
    }

    private func exportMemories() {
        let panel = NSSavePanel()
        panel.allowedContentTypes = [UTType(filenameExtension: "jsonl") ?? .json]
        panel.nameFieldStringValue = "gemdex-memories-\(Self.today).jsonl"
        panel.canCreateDirectories = true
        if panel.runModal() == .OK, let url = panel.url {
            Task { await model.exportAll(to: url) }
        }
    }

    private func importMemories() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = true
        panel.message = "Choose a Gemdex export: a .zip, its unzipped folder, or a JSONL file"
        panel.prompt = "Import"
        panel.allowedContentTypes = [.zip, .json, UTType(filenameExtension: "jsonl") ?? .json, .plainText]
        if panel.runModal() == .OK, let url = panel.url {
            Task { await model.importFile(url) }
        }
    }

    private static let todayFormatter: DateFormatter = {
        let f = DateFormatter(); f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    static var today: String {
        todayFormatter.string(from: Date())
    }
}

/// A compact glass pill showing the local embedding model status with a live
/// status dot.
struct BackendBadge: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        if model.legacyMemoryCount > 0 && !model.embeddingIsBusy && !(model.showSettings && model.settingsPage == .storage) {
            RestoreSearchButton(opensProgress: true) {
                Label("\(model.restoreActionTitle)…", systemImage: "arrow.triangle.2.circlepath")
                    .labelStyle(.titleAndIcon)
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 11)
                    .padding(.vertical, 5)
                    .glassSurfaceInteractive(cornerRadius: 999)
            }
            .buttonStyle(.plain)
            .help("Restore missing search entries on this Mac")
        } else {
            status
        }
    }

    private var status: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(color)
                .frame(width: 7, height: 7)
                .shadow(color: color.opacity(0.7), radius: 3)
            Text(model.backendLabel)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.primary)
        }
        .padding(.horizontal, 11)
        .padding(.vertical, 5)
        .glassSurface(cornerRadius: 999, tint: color)
        .help(model.backendLabel)
    }

    private var color: Color {
        model.backendNeedsAttention ? Brand.terracotta : Brand.gold
    }
}

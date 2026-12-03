import SwiftUI

enum SettingsPage: String, CaseIterable {
    case provider = "AI provider"
    case automatic = "Auto-ingest"
    case storage = "Storage & appearance"
}

/// Settings: the AI provider for ingestion and hygiene (OpenRouter or Claude
/// Code), the local embedding model (status, install, migrate), and appearance.
struct StorageSettingsView: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    var isEmbedded: Bool = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Picker("Settings section", selection: $model.settingsPage) {
                ForEach(SettingsPage.allCases, id: \.self) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented).labelsHidden().padding(.horizontal, 20)
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    switch model.settingsPage {
                    case .provider: InferenceSettingsSection()
                    case .automatic: AutoIngestSection()
                    case .storage:
                        embeddingSection
                        appearanceSection
                    }
                }
                .padding(20)
            }
        }
        .frame(width: isEmbedded ? nil : 620)
        .frame(minHeight: isEmbedded ? 0 : 560)
        .frame(maxWidth: isEmbedded ? 640 : .infinity, maxHeight: isEmbedded ? .infinity : nil)
        .background(isEmbedded ? nil : BrandBackdrop())
        .task { await refresh() }
    }

    private var header: some View {
        HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 4) {
                Label("Settings", systemImage: "gearshape")
                    .font(.title3.bold())
                    .labelStyle(.titleAndIcon)
                Text("Memories live in ~/.gemdex on this Mac and are embedded locally. Ingestion and cleanup use the AI provider you choose below.")
                    .font(.callout).foregroundStyle(.secondary)
            }
            Spacer()
            Button {
                if isEmbedded {
                    model.showSettings = false
                } else {
                    dismiss()
                }
            } label: {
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
        .padding(20)
    }

    private var embeddingSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Local embedding model").font(.headline)
            Text("EmbeddingGemma 2 on MLX embeds memory text on this Mac (Apple Silicon only). Memories saved with an earlier embedding model (BGE-M3 or Gemini) need a one-time, confirmed migration before they appear in search.")
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            EmbeddingModelPanel(allowsMigration: true)
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .glassSurface(cornerRadius: Metric.radiusCard)
        }
    }

    private var appearanceSection: some View {
        @AppStorage(Appearance.storageKey) var appearanceRaw = Appearance.system.rawValue
        return VStack(alignment: .leading, spacing: 10) {
            Text("Appearance").font(.headline)
            Picker("", selection: $appearanceRaw) {
                ForEach(Appearance.allCases) { option in
                    Text(option.label).tag(option.rawValue)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            Text("OLED Pure Black renders the window and sidebar as true black so unlit pixels stay fully off.")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    private func refresh() async {
        await model.refreshConfig()
        await model.refreshEmbeddingStatus()
    }
}

private struct AutoIngestSection: View {
    @EnvironmentObject var model: AppModel
    @State private var confirmEnable = false

    private var provider: String { InferenceCopy.providerName(model.inferenceReadiness?.provider) }
    private var disclosure: String {
        "Session text will be sent to \(provider) without asking each time. " + (model.inferenceReadiness?.isOpenRouter == true ? "Runs are billed to your OpenRouter key." : "Runs use your Claude Code account.")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Ingest new sessions automatically").font(.headline)
            Text("While Gemdex is open, check all detected session sources and added folders. Only sessions active after you turn this on are eligible; older history stays manual.")
                .font(.callout).foregroundStyle(.secondary)
            if let state = model.autoIngest {
                VStack(alignment: .leading, spacing: 12) {
                    Toggle("Auto-ingest", isOn: Binding(get: { state.enabled }, set: { enabled in
                        if enabled { confirmEnable = true } else { Task { await model.updateAutoIngest(enabled: false) } }
                    }))
                    .toggleStyle(.switch)
                    .disabled(!state.enabled && !model.ingestionIsReady)
                    Divider()
                    Picker("Check every", selection: Binding(get: { state.intervalMinutes }, set: { minutes in
                        Task { await model.updateAutoIngest(interval: minutes) }
                    })) {
                        ForEach(Set([15, 30, 60, 240, 1440, state.intervalMinutes]).sorted(), id: \.self) { minutes in
                            Text(minutes == 1440 ? "day" : minutes % 60 == 0 ? "\(minutes / 60) \(minutes == 60 ? "hour" : "hours")" : "\(minutes) minutes").tag(minutes)
                        }
                    }.fixedSize()
                    if state.enabled || state.running {
                        if state.running {
                            Text("Checking sessions…").font(.caption)
                        } else if let next = state.nextRunAt {
                            Text("Next check: \(Format.date(next))").font(.caption)
                        }
                        if let last = state.lastRunAt {
                            Text("Last check: \(Format.relative(last)) · \(state.lastSaved ?? 0) saved · \(state.lastFailed ?? 0) failed").font(.caption)
                        }
                        if let error = state.lastError { ErrorText(error) }
                    }
                }
                .disabled(model.autoIngestSaving)
                .padding(14).frame(maxWidth: .infinity, alignment: .leading)
                .glassSurface(cornerRadius: Metric.radiusCard)
                Text(disclosure).font(.callout).foregroundStyle(.secondary)
                if !model.ingestionIsReady { Button("Set up AI provider…") { model.settingsPage = .provider } }
            } else if model.autoIngestError == nil { ProgressView().controlSize(.small) }
            if let error = model.autoIngestError {
                ErrorText(error)
                Button("Try Again") { Task { await model.loadAutoIngest() } }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: model.autoIngest?.enabled) {
            repeat {
                await model.loadAutoIngest()
                guard model.autoIngest?.enabled == true else { return }
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            } while !Task.isCancelled
        }
        .alert("Turn on auto-ingest with \(provider)?", isPresented: $confirmEnable) {
            Button("Cancel", role: .cancel) {}
            Button("Turn On") { Task { await model.updateAutoIngest(enabled: true) } }
        } message: {
            Text("This includes new activity in all detected sources and added folders, regardless of the filters in Ingest. \(disclosure)")
        }
    }
}

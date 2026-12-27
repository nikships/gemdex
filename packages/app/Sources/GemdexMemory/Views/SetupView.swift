import SwiftUI

/// First-run screen shown while the local embedding model is not installed
/// (`config.configured == false`). Installing is an explicit, confirmed action;
/// progress stays visible here and in the Activity Center.
struct SetupView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        ScrollView {
            VStack(spacing: 24) {
                header
                ActivityRail(hiding: .embedding)
                VStack(alignment: .leading, spacing: 14) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Set up local search").font(.title3.bold())
                        Text("Search text, images, audio and video on this Mac with EmbeddingGemma 2. If you used the lightweight model in v1.0.53, install the full model to search media again. Your memories and files stay in place.")
                            .font(.callout).foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    EmbeddingModelPanel(allowsMigration: false)
                    Label("Requires an Apple Silicon Mac running macOS 27 or later (Apple Neural Engine).",
                          systemImage: "cpu")
                        .font(.caption).foregroundStyle(.secondary)
                }
                .padding(22)
                .frame(maxWidth: 620, alignment: .leading)
                .glassSurface(cornerRadius: Metric.radiusPanel)
            }
            .padding(40)
            .frame(maxWidth: .infinity)
        }
        .background(BrandBackdrop())
        .task { await model.refreshEmbeddingStatus() }
    }

    private var header: some View {
        VStack(spacing: 12) {
            (Brand.image("logo-mark") ?? Image(systemName: "brain.head.profile"))
                .resizable().scaledToFit().frame(width: 92, height: 92)
                .shadow(color: Brand.gold.opacity(0.35), radius: 22, y: 8)
            if let wordmark = Brand.image("wordmark") {
                wordmark.resizable().scaledToFit().frame(maxWidth: 280)
            } else {
                Text("Gemdex Memory").font(.largeTitle.bold())
            }
            Text("Your memories live in ~/.gemdex on this Mac. Ingestion and cleanup use OpenRouter or your Claude Code CLI, chosen in Settings.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 560)
        }
    }
}

/// Local embedding model status with install (and optionally migrate)
/// controls. Shared by the setup screen and the Storage & Models panel. Every
/// job needs explicit confirmation; progress is owned by `AppModel`.
struct EmbeddingModelPanel: View {
    @EnvironmentObject var model: AppModel
    let allowsMigration: Bool

    @State private var confirmInstall = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let state = model.embeddingStatus {
                HStack(spacing: 8) {
                    Image(systemName: statusIcon(state))
                        .foregroundStyle(statusColor(state))
                    Text(statusTitle(state)).font(.callout.bold())
                }
                Text(state.model).font(.caption.monospaced()).foregroundStyle(.secondary)
                    .textSelection(.enabled)
                if let message = state.message, !message.isEmpty {
                    Text(message).font(.callout)
                        .foregroundStyle(state.status == "error" ? Brand.terracotta : Color.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                if state.isRunning {
                    if let total = state.total, total > 0 {
                        ProgressView(value: Double(min(state.completed ?? 0, total)), total: Double(total))
                            .tint(Brand.sage)
                        Text("\(state.completed ?? 0) / \(total)").font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    } else {
                        ProgressView().controlSize(.small)
                    }
                    Text("Keep Gemdex running until this finishes. Progress also shows in the activity bar.")
                        .font(.caption).foregroundStyle(.secondary)
                }
                HStack(spacing: 8) {
                    if !state.installed {
                        Button(state.status == "error" ? "Retry installation…" : "Install local model…") {
                            confirmInstall = true
                        }
                        .brandPrimary()
                        .disabled(model.embeddingIsBusy)
                    }
                    Button("Refresh status") { Task { await model.refreshEmbeddingStatus() } }
                        .disabled(model.embeddingRequestPending)
                    if model.embeddingRequestPending { ProgressView().controlSize(.small) }
                }
                if allowsMigration && model.legacyMemoryCount > 0 && !state.isRunning {
                    legacyNotice(count: model.legacyMemoryCount)
                }
            } else {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Checking the local embedding model…").font(.callout).foregroundStyle(.secondary)
                }
            }
            if let error = model.embeddingError {
                Text(error).font(.callout).foregroundStyle(Brand.terracotta).textSelection(.enabled)
            }
        }
        .alert("Install the local embedding model?", isPresented: $confirmInstall) {
            Button("Cancel", role: .cancel) {}
            Button("Download & install") { Task { await model.startEmbeddingJob(.install) } }
        } message: {
            Text("Downloads the LiteRT-LM Apple Core AI runtime and EmbeddingGemma 2 model (~500 MB) to this Mac. Requires Apple Silicon and macOS 27+. Keep Gemdex running until it finishes.")
        }
    }

    private func legacyNotice(count: Int) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("\(model.restoreActionTitle) for \(count) \(count == 1 ? "memory" : "memories")",
                  systemImage: "arrow.triangle.2.circlepath")
                .font(.callout.bold())
            Text(model.embeddingStatus?.restorationDetail ?? "")
                .font(.callout).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            RestoreSearchButton { Text("\(model.restoreActionTitle)…") }
                .brandPrimary()
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassSurface(cornerRadius: Metric.radiusCard, tint: Brand.gold)
    }

    private func statusTitle(_ state: EmbeddingStatus) -> String {
        switch state.status {
        case "installed": return state.legacyMemories == 0 ? "Installed · Search is up to date" : "Installed"
        case "installing": return "Installing…"
        case "migrating": return "Restoring search…"
        case "error": return "Needs attention"
        default: return "Not installed"
        }
    }

    private func statusIcon(_ state: EmbeddingStatus) -> String {
        switch state.status {
        case "installed": return "checkmark.seal.fill"
        case "installing", "migrating": return "arrow.down.circle"
        case "error": return "exclamationmark.triangle.fill"
        default: return "shippingbox"
        }
    }

    private func statusColor(_ state: EmbeddingStatus) -> Color {
        switch state.status {
        case "installed": return Brand.sage
        case "error": return Brand.terracotta
        default: return Brand.gold
        }
    }
}

private extension EmbeddingStatus {
    var restorationDetail: String {
        switch requiresReembedding {
        case false: return "Search and duplicate scans already work. This lets search match memory titles by meaning, and adds any saved images or audio missing from search."
        case true: return "Some memories use an older index. Update them to enable search and duplicate scans, and index any missing media."
        case nil: return "Update memories from older indexes and index any saved media missing from search."
        }
    }
}

/// Both entry points confirm the same local job; neither starts it on appearance.
struct RestoreSearchButton<Label: View>: View {
    @EnvironmentObject var model: AppModel
    @State private var confirming = false
    var opensProgress = false
    @ViewBuilder let label: () -> Label

    var body: some View {
        let count = model.legacyMemoryCount
        Button { confirming = true } label: { label() }
            .disabled(model.embeddingIsBusy || count == 0)
            .alert("\(model.restoreActionTitle) for \(count) \(count == 1 ? "memory" : "memories")?", isPresented: $confirming) {
                Button("Cancel", role: .cancel) {}
                Button(model.restoreActionTitle) {
                    if opensProgress { model.openActivity(.embedding) }
                    Task { await model.startEmbeddingJob(.migrate) }
                }
            } message: {
                Text("\(model.embeddingStatus?.restorationDetail ?? "") Your memories and files stay on this Mac. Keep Gemdex open until it finishes.")
            }
    }
}

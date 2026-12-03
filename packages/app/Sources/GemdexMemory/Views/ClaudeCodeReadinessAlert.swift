import SwiftUI

/// Inline card shown in Ingest and Hygiene when the selected AI provider
/// can't run yet. It fixes the common cases in place: paste an OpenRouter key
/// (which also switches the provider to OpenRouter), re-check, or jump to
/// Settings. Its text must not use `.fixedSize(vertical:)`: AppKit measures
/// the window's minimum size with a near-zero width, where fixed-size
/// wrapping text reports ~1,800 pt and pushes the whole panel off-screen.
struct InferenceReadinessAlert: View {
    @EnvironmentObject var model: AppModel
    /// Short line naming what is blocked.
    let blockedFeature: String
    var showsSettingsButton = true
    @State private var key = ""

    var body: some View {
        let readiness = model.inferenceReadiness
        let checking = model.inferenceIsChecking
        let color: Color = checking ? Brand.gold : Brand.terracotta
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: checking ? "hourglass.circle.fill" : "key.fill")
                .font(.title3)
                .foregroundStyle(color)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 8) {
                Text(InferenceCopy.title(readiness, checking: checking)).font(.callout.bold())
                Text(InferenceCopy.detail(readiness))
                    .font(.callout)
                    .foregroundStyle(.primary.opacity(0.82))
                Text(blockedFeature)
                    .font(.caption).foregroundStyle(.secondary)
                if !checking && readiness?.status != "ready" {
                    keyEntry
                }
                if let error = model.inferenceError ?? model.claudeCodeError {
                    Text(error).font(.caption).foregroundStyle(Brand.terracotta)
                }
                HStack(spacing: 8) {
                    Button {
                        Task { await model.checkClaudeCode() }
                    } label: {
                        HStack(spacing: 6) {
                            if checking { ProgressView().controlSize(.small) }
                            Text(checking ? "Checking…" : "Check Again")
                        }
                    }
                    .disabled(checking)
                    if showsSettingsButton {
                        Button("AI Provider Settings…") { model.openSettings() }
                    }
                }
                .controlSize(.small)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(color.opacity(0.10), in: RoundedRectangle(cornerRadius: Metric.radiusCard, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Metric.radiusCard, style: .continuous)
                .strokeBorder(color.opacity(0.6), lineWidth: 1)
        )
    }

    private var keyEntry: some View {
        HStack(spacing: 8) {
            SecureField("OpenRouter API key (sk-or-…)", text: $key)
                .textFieldStyle(.roundedBorder)
                .frame(maxWidth: 300)
                .onSubmit(save)
            Button("Use OpenRouter", action: save)
                .brandPrimary()
                .controlSize(.small)
                .disabled(key.trimmingCharacters(in: .whitespaces).isEmpty || model.inferenceSaving)
            if model.inferenceSaving { ProgressView().controlSize(.small) }
            Link("Get a key", destination: URL(string: "https://openrouter.ai/settings/keys")!)
                .font(.caption)
        }
    }

    private func save() {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        Task {
            if await model.updateInference(provider: "openrouter", openRouterKey: trimmed) {
                key = ""
            }
        }
    }
}

/// One-line cost estimate for a run, shown next to the primary action.
struct CostLine: View {
    @EnvironmentObject var model: AppModel
    let estimates: [IngestCostEstimate]
    let inputTokens: Int
    let outputTokens: Int

    var body: some View {
        let estimate = estimates.first
        HStack(spacing: 8) {
            Image(systemName: "dollarsign.circle").foregroundStyle(Brand.gold)
            VStack(alignment: .leading, spacing: 1) {
                Text(estimate.map { "≈ \(Format.usd($0.usd)) with \($0.model)" } ?? "Cost unavailable")
                    .font(.callout.monospacedDigit().bold())
                Text("\(Format.tokens(inputTokens)) in / \(Format.tokens(outputTokens)) out tokens · \(InferenceCopy.billing(model.inferenceReadiness))")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .help("Estimated from the text size at the model's list price.")
    }
}

/// User-facing copy for the selected provider's readiness.
enum InferenceCopy {
    static func providerName(_ provider: String?) -> String {
        provider == "openrouter" ? "OpenRouter" : "Claude Code"
    }

    static func title(_ readiness: InferenceReadiness?, checking: Bool) -> String {
        if checking { return "Checking \(providerName(readiness?.provider))…" }
        switch (readiness?.provider, readiness?.status) {
        case (_, "ready"): return "\(providerName(readiness?.provider)) is ready"
        case ("openrouter", "needs-key"): return "Add your OpenRouter key"
        case ("openrouter", _): return "OpenRouter can't run yet"
        case (_, "missing"): return "Choose an AI provider"
        case (_, "unauthenticated"): return "Claude Code isn't signed in"
        default: return "\(providerName(readiness?.provider)) check failed"
        }
    }

    static func detail(_ readiness: InferenceReadiness?) -> String {
        switch (readiness?.provider, readiness?.status) {
        case ("openrouter", "needs-key"):
            return "Ingestion and cleanup run on a model through OpenRouter. Paste an API key to start."
        case ("openrouter", _):
            return readiness?.message ?? "Check the key and credits, or paste a new key."
        case (_, "missing"):
            return "Claude Code isn't installed on this Mac. Paste an OpenRouter key to use any model instead, or install Claude Code (docs.claude.com/claude-code) to use your Claude plan."
        case (_, "unauthenticated"):
            return "Run `claude` in a terminal and sign in, or paste an OpenRouter key to use that instead."
        default:
            return readiness?.message ?? "Gemdex couldn't confirm the provider works."
        }
    }

    static func billing(_ readiness: InferenceReadiness?) -> String {
        readiness?.provider == "openrouter" ? "billed to your OpenRouter key" : "covered by a Claude subscription login"
    }
}

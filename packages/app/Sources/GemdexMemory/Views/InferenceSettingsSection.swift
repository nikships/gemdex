import SwiftUI

/// Settings → "AI for ingestion & cleanup": choose OpenRouter (API key + any
/// structured-output model) or the local Claude Code CLI, see the key's
/// credit, pick a model from the live OpenRouter catalog, and run a one-call
/// connection test. The sidecar stores the key in `~/.gemdex/.env` and never
/// sends it back; the app only ever sees a hint like `sk-or-…2e6a`.
struct InferenceSettingsSection: View {
    @EnvironmentObject var model: AppModel
    @State private var keyDraft = ""
    @State private var replacingKey = false
    @State private var showModelPicker = false
    @State private var testing = false
    @State private var testResult: InferenceTestResult?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("AI for ingestion & cleanup").font(.headline)
            Text("Digests your sessions and judges duplicate groups. Memories are still embedded on this Mac; only the text being digested or judged is sent to the provider.")
                .font(.caption).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if let settings = model.inferenceSettings {
                if model.autoIngest?.enabled == true {
                    Text("Changing provider or model turns off auto-ingest. You can turn it on again for the new provider.")
                        .font(.caption).foregroundStyle(.secondary)
                }
                Picker("", selection: Binding(
                    get: { settings.provider },
                    set: { provider in Task { await model.updateInference(provider: provider); testResult = nil } }
                )) {
                    Text("OpenRouter").tag("openrouter")
                    Text("Claude Code").tag("claude-code")
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(maxWidth: 320)
                .disabled(model.inferenceSaving)

                VStack(alignment: .leading, spacing: 12) {
                    statusRow(settings)
                    Divider()
                    if settings.provider == "openrouter" {
                        openRouterRows(settings)
                    } else {
                        claudeCodeRows(settings)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .glassSurface(cornerRadius: Metric.radiusCard)
            } else if model.inferenceError == nil {
                ProgressView().controlSize(.small)
            }
            if let error = model.inferenceError {
                ErrorText(error)
                Button("Reload Settings") { Task { await model.loadInferenceSettings() } }
            }
        }
        .task {
            await model.loadInferenceSettings()
        }
    }

    // MARK: Status + test

    private func statusRow(_ settings: InferenceSettings) -> some View {
        let ready = settings.status == "ready"
        let checking = settings.status == "checking" || model.claudeCodeCheckPending
        return HStack(alignment: .top, spacing: 10) {
            Image(systemName: ready ? "checkmark.seal.fill" : (checking ? "hourglass" : "exclamationmark.triangle.fill"))
                .foregroundStyle(ready ? Brand.sage : (checking ? Brand.gold : Brand.terracotta))
            VStack(alignment: .leading, spacing: 2) {
                Text(InferenceCopy.title(settings.readiness, checking: checking)).font(.callout.bold())
                Text(ready ? readyDetail(settings) : InferenceCopy.detail(settings.readiness))
                    .font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                if let testResult {
                    Text(testResult.ok
                         ? "Test passed · \(testResult.model ?? settings.model) · \(Int(testResult.latencyMs ?? 0)) ms" + (testResult.costUsd.map { " · \(Format.usd($0))" } ?? "")
                         : "Test failed: \(testResult.error ?? "unknown error")")
                        .font(.caption)
                        .foregroundStyle(testResult.ok ? Brand.sage : Brand.terracotta)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                Task { await model.checkClaudeCode(); await model.loadInferenceSettings() }
            } label: {
                Text("Check Again")
            }
            .disabled(checking)
            Button {
                Task { await runTest() }
            } label: {
                HStack(spacing: 6) {
                    if testing { ProgressView().controlSize(.small) }
                    Text("Test")
                }
            }
            .disabled(!ready || testing)
            .help("Send one tiny request to the selected model")
        }
    }

    private func readyDetail(_ settings: InferenceSettings) -> String {
        var parts = ["Model \(settings.model)", "\(settings.concurrency) at a time"]
        if let pricing = settings.pricing {
            parts.append("\(Format.usd(pricing.inputUsdPerMTok)) in / \(Format.usd(pricing.outputUsdPerMTok)) out per M tokens")
        }
        return parts.joined(separator: " · ")
    }

    private func runTest() async {
        guard let api = model.api else { return }
        testing = true
        defer { testing = false }
        do { testResult = try await api.testInference() }
        catch { testResult = InferenceTestResult(ok: false, model: nil, latencyMs: nil, costUsd: nil, error: error.localizedDescription) }
    }

    // MARK: OpenRouter

    @ViewBuilder
    private func openRouterRows(_ settings: InferenceSettings) -> some View {
        let openrouter = settings.openrouter
        Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 14, verticalSpacing: 10) {
            GridRow {
                Text("API key").foregroundStyle(.secondary)
                if openrouter.hasKey && !replacingKey {
                    HStack(spacing: 8) {
                        Text(openrouter.keyHint ?? "Saved").font(.callout.monospaced())
                        if let info = openrouter.keyInfo {
                            Text(creditText(info)).font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if openrouter.environmentKey == true {
                            Text("From environment").font(.caption)
                                .help("Change or unset OPENROUTER_API_KEY in the launch environment, then reopen Gemdex.")
                        } else {
                            Button("Replace…") { replacingKey = true }
                            Button("Remove") { Task { await model.updateInference(openRouterKey: "") } }
                        }
                    }
                } else {
                    HStack(spacing: 8) {
                        SecureField("sk-or-…", text: $keyDraft)
                            .textFieldStyle(.roundedBorder)
                            .onSubmit(saveKey)
                        Button("Save", action: saveKey)
                            .disabled(keyDraft.trimmingCharacters(in: .whitespaces).isEmpty || model.inferenceSaving)
                        if replacingKey {
                            Button("Cancel") { replacingKey = false; keyDraft = "" }
                        }
                        Link("Get a key", destination: URL(string: "https://openrouter.ai/settings/keys")!)
                            .font(.caption)
                    }
                }
            }
            GridRow {
                Text("Model").foregroundStyle(.secondary)
                HStack(spacing: 8) {
                    Button {
                        showModelPicker = true
                    } label: {
                        HStack(spacing: 6) {
                            Text(modelName(openrouter.model)).lineLimit(1)
                            Image(systemName: "chevron.up.chevron.down").font(.caption2)
                        }
                    }
                    .popover(isPresented: $showModelPicker, arrowEdge: .bottom) {
                        ModelPickerView(selected: openrouter.model, defaultModel: openrouter.defaultModel) { id in
                            showModelPicker = false
                            Task { await model.updateInference(model: id); testResult = nil }
                        }
                        .environmentObject(model)
                    }
                    if modelName(openrouter.model) != openrouter.model {
                        Text(openrouter.model).font(.caption.monospaced()).foregroundStyle(.secondary)
                            .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                    }
                    if openrouter.model != openrouter.defaultModel {
                        Button("Use Recommended") {
                            Task { await model.updateInference(model: openrouter.defaultModel) }
                        }
                        .buttonStyle(.link)
                        .font(.caption)
                    }
                }
            }
        }
        .font(.callout)
    }

    private func modelName(_ id: String) -> String {
        model.inferenceCatalog?.models.first { $0.id == id }?.name ?? id
    }

    private func creditText(_ info: OpenRouterKeyInfo) -> String {
        var parts: [String] = []
        if let label = info.label, !label.isEmpty { parts.append(label) }
        if let remaining = info.limitRemainingUsd {
            parts.append("\(Format.usd(remaining)) left")
        } else if let usage = info.usageUsd {
            parts.append("\(Format.usd(usage)) used")
        }
        if info.isFreeTier == true { parts.append("free tier") }
        return parts.joined(separator: " · ")
    }

    private func saveKey() {
        let trimmed = keyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        Task {
            if await model.updateInference(provider: "openrouter", openRouterKey: trimmed) {
                keyDraft = ""
                replacingKey = false
            }
        }
    }

    // MARK: Claude Code

    @ViewBuilder
    private func claudeCodeRows(_ settings: InferenceSettings) -> some View {
        let cc = settings.claudeCode
        Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 14, verticalSpacing: 6) {
            GridRow {
                Text("Model").foregroundStyle(.secondary)
                Text("Claude Haiku (claude -p), with your existing Claude login")
            }
            if let version = cc.version {
                GridRow {
                    Text("Version").foregroundStyle(.secondary)
                    Text(version).font(.caption.monospaced()).textSelection(.enabled)
                }
            }
            if let path = cc.path {
                GridRow {
                    Text("Path").foregroundStyle(.secondary)
                    Text(path).font(.caption.monospaced()).textSelection(.enabled)
                        .lineLimit(1).truncationMode(.middle)
                }
            }
            GridRow {
                Text("Billing").foregroundStyle(.secondary)
                Text("A Claude subscription login covers runs; usage counts toward your plan limits.")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .font(.callout)
    }
}

/// Searchable list of OpenRouter models that support structured outputs.
private struct ModelPickerView: View {
    @EnvironmentObject var model: AppModel
    let selected: String
    let defaultModel: String
    let onPick: (String) -> Void
    @State private var query = ""
    @State private var sort: Sort = .price

    enum Sort: String, CaseIterable, Identifiable {
        case price = "Cheapest"
        case name = "Name"
        case context = "Context"
        var id: String { rawValue }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                TextField("Search models", text: $query)
                    .textFieldStyle(.roundedBorder)
                Picker("", selection: $sort) {
                    ForEach(Sort.allCases) { Text($0.rawValue).tag($0) }
                }
                .labelsHidden()
                .fixedSize()
            }
            if let catalog = model.inferenceCatalog {
                if filtered(catalog.models).isEmpty {
                    Text("No matching structured-output models.").foregroundStyle(.secondary)
                }
                List(filtered(catalog.models)) { option in
                    Button {
                        onPick(option.id)
                    } label: {
                        HStack(alignment: .firstTextBaseline) {
                            Image(systemName: option.id == selected ? "checkmark" : "")
                                .frame(width: 14)
                                .foregroundStyle(Brand.gold)
                            VStack(alignment: .leading, spacing: 1) {
                                HStack(spacing: 6) {
                                    Text(option.name).lineLimit(1)
                                    if option.id == defaultModel {
                                        Text("recommended")
                                            .font(.caption2.weight(.semibold))
                                            .padding(.horizontal, 5).padding(.vertical, 1)
                                            .background(Brand.sage.opacity(0.2), in: Capsule())
                                    }
                                }
                                Text(option.id).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
                            }
                            Spacer()
                            VStack(alignment: .trailing, spacing: 1) {
                                Text("\(Format.usd(option.inputUsdPerMTok)) / \(Format.usd(option.outputUsdPerMTok))")
                                    .font(.caption.monospacedDigit())
                                Text("\(option.contextLength / 1000)k ctx").font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .listStyle(.plain)
                Text("Prices are per million input / output tokens. Only models with structured outputs are listed.")
                    .font(.caption2).foregroundStyle(.secondary)
            } else if let error = model.catalogError {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Couldn't load the model list").font(.headline)
                    ErrorText(error)
                    Button("Try Again") { Task { await model.loadInferenceCatalog() } }
                    if !query.trimmingCharacters(in: .whitespaces).isEmpty {
                        Button("Use typed model ID") { onPick(query.trimmingCharacters(in: .whitespacesAndNewlines)) }
                    }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ProgressView("Loading models…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .padding(12)
        .frame(width: 520, height: 460)
        .task { await model.loadInferenceCatalog() }
    }

    private func filtered(_ models: [InferenceModelOption]) -> [InferenceModelOption] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        let matches = q.isEmpty ? models : models.filter { $0.id.lowercased().contains(q) || $0.name.lowercased().contains(q) }
        switch sort {
        case .price:
            return matches.sorted { ($0.id != defaultModel ? 1 : 0, $0.inputUsdPerMTok + $0.outputUsdPerMTok) < ($1.id != defaultModel ? 1 : 0, $1.inputUsdPerMTok + $1.outputUsdPerMTok) }
        case .name:
            return matches.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        case .context:
            return matches.sorted { $0.contextLength > $1.contextLength }
        }
    }
}

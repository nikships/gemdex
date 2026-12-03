import SwiftUI

/// The detail side of the split view. Shows a placeholder until a memory is
/// opened or a new one is started, then the editor.
struct DetailPane: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        ZStack {
            BrandBackdrop()

            VStack(spacing: 0) {
                ZStack {
                    if model.showSettings {
                        StorageSettingsView(isEmbedded: true)
                            .transition(.opacity.combined(with: .move(edge: .trailing)))
                    } else if model.showIngest {
                        IngestView(isEmbedded: true)
                            .transition(.opacity.combined(with: .move(edge: .trailing)))
                    } else if model.showHygiene {
                        HygieneView(isEmbedded: true)
                            .transition(.opacity.combined(with: .move(edge: .trailing)))
                    } else if model.isEditorOpen {
                        EditorView()
                            .transition(.opacity.combined(with: .move(edge: .trailing)))
                    } else {
                        placeholder
                            .transition(.opacity)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)

                // Activity Center: pinned below the detail content (never under
                // the translucent toolbar or across the sidebar) so progress and
                // Cancel stay reachable while navigating between panels.
                ActivityRail(hiding: openPanelJob)
                    .padding(.horizontal, 16)
                    .padding(.bottom, model.activityList.contains { $0.kind != openPanelJob } ? 14 : 0)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .animation(.spring(response: 0.4, dampingFraction: 0.85), value: model.showSettings || model.showIngest || model.showHygiene || model.isEditorOpen)
    }

    /// The job whose panel is currently showing its own progress.
    private var openPanelJob: JobKind? {
        if model.showSettings { return model.settingsPage == .storage ? .embedding : nil }
        if model.showIngest { return .ingest }
        if model.showHygiene { return .hygiene }
        return nil
    }

    private var placeholder: some View {
        VStack(spacing: 20) {
            (Brand.image("empty-chest") ?? Image(systemName: "archivebox"))
                .resizable().scaledToFit().frame(maxWidth: 200, maxHeight: 200)
                .shadow(color: Brand.terracotta.opacity(0.25), radius: 30, y: 10)
            VStack(spacing: 6) {
                Text("Your memory, beautifully kept.")
                    .font(.title3.weight(.semibold))
                Text("Select a memory to view, or create a new one.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 28)
            .padding(.vertical, 20)
            .glassSurface(cornerRadius: Metric.radiusPanel)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

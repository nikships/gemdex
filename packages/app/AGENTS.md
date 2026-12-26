# AGENTS.md — `packages/app` (Gemdex Memory, macOS)

> New features can land here as well as in `packages/web`. **Do not delete this
> package.**

Architecture quick-reference for the **native SwiftUI manage-only macOS app**.
It is a **thin HTTP client over a Node sidecar** and holds **no memory logic of
its own** — all retrieval/embedding/storage lives in the sidecar (`gemdex serve`
from `gemdex-mcp`, wrapping `gemdex-core` + LanceDB over the shared `~/.gemdex`
store). The app is **local-only**: memories live in `~/.gemdex` on this Mac,
embedded by the local EmbeddingGemma 2 model on MLX (text, images, audio and video in one vector space; no API key). It spawns
the sidecar, reads a localhost handshake, and drives a browse/create/edit/delete
UI (memories with image/audio/video/file attachments, semantic free-text
search and search by file, JSONL export/import). Chat-history ingestion and
memory hygiene use the sidecar's selected inference provider. Behavior changes belong
in `core`/`mcp`/`server`, not here. This is Swift/SwiftUI — the repo-wide TS
lint rules (`??` over `||`, no `eslint-disable`) do **not** apply.

## File map — `Sources/GemdexMemory/`

- `GemdexMemoryApp.swift` — `@main` `App`; `WindowGroup` + `Settings` scenes,
  menu commands (New Memory ⌘N, Refresh ⌘R, Check for Updates…), `AppDelegate`
  (quit-on-last-window-closed). `model.start()` fires `.onAppear`.
- `AppModel.swift` — `@MainActor ObservableObject`, the central state hub. Owns
  `SidecarManager` + `APIClient`, subscribes to `sidecar.$phase`, maps it to an
  `AppScreen`, and exposes all memory/config/settings async actions.
- `EditorModel.swift` — editor state: content/title plus attachment edits
  (pending picked files, stored attachments marked removed, caption drafts) and
  the save flow (create / update / caption PATCH, progress, error).
- `Models/Models.swift` — `Codable` DTOs for the sidecar API (`Memory`,
  `MemorySummary`, `ConfigSummary`, `EmbeddingStatus`, `ClaudeCodeReadiness`,
  `RecallResult`, ingest/hygiene DTOs, …). `Attachment.kind` is a raw string so
  legacy (`pdf`) and unknown kinds decode; inline previews are chosen from the
  mime type (`Attachment.previewKind`), everything else is a generic file.
- `Models/MediaTypes.swift` — table of the extensions/mime types the local
  sidecar accepts (used only to filter open panels and label files; the sidecar
  is the authority and enforces limits), `PendingAttachment`, `SearchFile`, and
  `AttachmentUpload` (base64 wire shape).
- `Services/SidecarManager.swift` — Node child-process lifecycle, launch-mode
  state machine, handshake parsing (the most complex file — see below).
- `Services/APIClient.swift` — `actor`; async localhost HTTP/JSON client.
- `Services/MemoryImport.swift` — opens a `.zip`, folder, or JSON/JSONL export,
  inlines attachments referenced by a relative `file` path (contained to the
  export, checksum-verified when `sha256` is present), and builds import batches.
- `Services/UpdaterController.swift` — Sparkle wrapper; real updater only under
  `#if SPARKLE_ENABLED`, otherwise a no-op that disables the menu item.
- `Views/*` — per-screen SwiftUI: `RootView` (screen switch), `MainView`,
  `SidebarView` (incl. Search by file… button + file chip), `DetailPane`,
  `EditorView`, `AttachmentsSection` (Attach…, stored rows with inline
  image/audio/video preview, caption edit, Open / Save…, remove; pending rows), `SetupView` (local model install; also hosts the
  shared `EmbeddingModelPanel`), `RecoveryView`, `LaunchOverlay`,
  `StorageSettingsView` (Storage & Models), `IngestView`, `HygieneView`
  (memory-hygiene panel: scan → judge → review/delete/dismiss),
  `ClaudeCodeReadinessAlert` (shared Claude Code alert + `ClaudeModelCostSummary`
  list-price line), `ActivityRail` (global progress/cancel/open strip for long
  jobs), `Theme.swift` (brand).
- `Models/JobActivity.swift` — Activity Center DTOs (`JobKind` / `JobPhase` /
  `JobActivity`). Long-running work is owned by `AppModel.activities`, not
  panel-local `@State`, so navigating away never loses progress.
- `macos/` — `build-app.sh` (assemble `.app`), `stage-sidecar.sh` (bundle
  Node+sidecar into Resources), `embed-sparkle.sh`, `sign-app.sh`,
  `package-dmg.sh`, `entitlements.plist`.
- `Package.swift` — SwiftPM, single executable target `GemdexMemory`, macOS 13;
  defines `SPARKLE_ENABLED` + links `Sparkle.framework` only when
  `GEMDEX_SPARKLE=1`. `VERSION` — bundle version string (`0.4.0`).

## Sidecar launch state machine (`SidecarManager`)

`@MainActor`; publishes `@Published phase: SidecarPhase`
(`.starting` / `.ready(base,token)` / `.needsNode` /
`.needsBootstrap(previouslyInstalled,detail)` / `.installing` / `.failed`).
All probing/spawning runs in `Task.detached`; results are published back via
`MainActor.run`. `start()` first kills any prior child, then picks a mode in
strict precedence:

1. **dev** — `GEMDEX_SERVE_CMD` non-empty → login shell runs
   `exec node "$GEMDEX_SERVE_CMD" serve --port 0`.
2. **bundled** — release `.app` ships `Contents/Resources/node/bin/node` +
   `Contents/Resources/sidecar/dist/index.js`; launched directly as
   `node sidecar/dist/index.js serve --port 0` (bundled node's dir prepended to
   PATH). No user Node needed.
3. **offline** — else if `node` **and** `npx` resolve on the **login-shell**
   PATH (`zsh -lc`, so Homebrew/nvm are visible — a Finder-launched `.app`
   otherwise gets a minimal PATH) → `exec npx --offline gemdex-mcp serve --port 0`
   (cache-only, **zero network**).
4. **needsNode** — nothing available → recovery UI.

Network install is **never** done implicitly. Only a user-approved
`bootstrap(install: true)` runs the one permitted network install,
`exec npx -y gemdex-mcp serve --port 0`, and on success writes the non-secret
marker `~/.gemdex/desktop.json` (`previouslyInstalled` reads it to tailor the
recovery copy). `bootstrap(install: false)` is a cache-only retry; if a bundled
sidecar exists it always wins over both.

## Handshake + localhost contract

The spawned sidecar prints one line `PORT=<n> TOKEN=<hex>` to stdout (token
optional for old builds). `readHandshake` reads stdout on a background queue
until the first newline (20s timeout / 4KB cap so a hung child can't wedge
launch), parses it, and flips to `.ready(base: http://127.0.0.1:<port>, token)`.
`APIClient` then sends every request with header `X-Gemdex-Token: <token>`; the
sidecar binds `127.0.0.1` only and rejects untokened requests. No `Origin`
header is set — the serve layer treats absent-Origin as a same-process caller.
The child `Process` is held in a thread-safe `ProcessHolder` and terminated
**synchronously** on `NSApplication.willTerminateNotification`, so the sidecar
never outlives the app.

Routes used by `APIClient`: `GET /health`, `GET /config`, `POST /config/check`,
`GET /settings/embedding`, `POST /settings/embedding/install`,
`POST /settings/embedding/migrate`, `GET|POST /memories`,
`GET|PUT|DELETE /memories/:id`, `PATCH /memories/:id/attachments` (captions
only), `GET /memories/:id/attachments/:attachmentId` (stream bytes),
`POST /recall` (semantic search by text and/or attached media), `GET /export.jsonl`,
`POST /import`, the ingestion set: `GET /ingest/sources`,
`POST|DELETE /ingest/folders`, `POST /ingest/scan`, `POST /ingest/start`,
`GET /ingest/status` (`trigger: manual | auto` labels scheduled runs),
`POST /ingest/cancel`, `GET|PUT /settings/auto-ingest` (sidecar-scheduled
ingestion of new sessions; see the
[sidecar contract](../mcp/AGENTS.md#auto-ingest)), and the memory-hygiene set:
`GET /hygiene/report`, `POST /hygiene/scan`, `POST /hygiene/start`,
`GET /hygiene/status`, `POST /hygiene/cancel`, `POST /hygiene/apply`,
`POST /hygiene/dismiss`. `PUT /memories/:id` always sends content/title and
sends `attachments` only when files were added or removed. That list REPLACES
the stored one: reject malformed editor inventories and abort the PUT if the full
bytes of any retained file cannot be read. Re-send each with its original ID,
MIME and caption unless edited; `attachments: []` clears. Caption-only
edits go through `PATCH /memories/:id/attachments` and never re-embed. Requests
that carry media use a separate `URLSession` with a 15-minute timeout, since
the model embeds the files before the sidecar answers.

## Readiness gates

`GET /config` returns `{configured, embedding, claudeCode, inference}`.
`inference` (`{provider, status, message?, model}`) is the readiness of the
provider selected for ingestion and hygiene: `claude-code` (default) or
`openrouter` (user API key, managed through `GET|PUT /settings/inference`,
`POST /settings/inference/test`, `GET /settings/inference/models`). The
sidecar gates ingest/hygiene start on it, so run buttons should follow
`inference.status` rather than `claudeCode.status` alone.

- **Memory UI** is gated only on `configured` (the local EmbeddingGemma 2/MLX model is
  installed and the store is mounted). `AppModel.syncConfigGate()` shows
  `SetupView` while it is false; memory routes answer
  `503 {needsInstall: true}` in that state and `handleNeedsInstall` routes back
  to setup.
- Local scans do not require an AI account. `IngestModel` and `HygieneModel` are owned by `AppModel` so closing a panel preserves the selected rows and review position. Ingest sends only included paths in the current filtered view. Duplicate deletion requires explicit confirmation; never preselect keepers or memories with attachments.

### Local embedding model

`SetupView` and the **Storage & Models** panel share `EmbeddingModelPanel`:
status (`not-installed | installed | installing | migrating | error`), model id,
message, and determinate progress. `POST /settings/embedding/install`
(~1.5 GB download, ~1.9 GB on disk: the full mlx-vlm runtime with vision and audio; Apple Silicon only) requires a confirmation alert, answers
`202`, and is polled through `GET /settings/embedding`; `409` means a job is
already running and the app reconciles by polling. When it finishes,
`syncConfigGate()` re-runs so a fresh install mounts the manager.

- Use `GET /settings/embedding` for the inventory: `legacyMemories` counts distinct parents needing missing media vectors or older-index migration. Preserve that count across cheap `/config` probes and job progress that omit it. Only `requiresReembedding: true` blocks duplicate scans.
- A positive count exposes a restore action in the toolbar and Storage & appearance. Only confirmation sends `POST /settings/embedding/migrate`. Reuse the install job's exclusion, polling and Activity Center progress. Zero means no prompt or rebuild.

### Inference settings

**AI provider** manages Claude Code or OpenRouter. **Auto-ingest** is separately opt-in: its scope is all detected and added folders, independent of the manual picker. Keep that scope, billing, and provider visible when enabling it.

## Concurrency model

`SidecarManager` and `AppModel` are `@MainActor`; `phase` flows
`@Published → Combine sink → AppModel.handle(phase:)`. `APIClient` is an `actor`
(serializes baseURL/token mutation + requests). Slow/blocking work (probing,
spawning, import file IO) runs in `Task.detached`; export writes from a serial
URLSession delegate queue. UI state is always mutated back on the main actor.

## Activity Center (long-running jobs)

Ingest, hygiene, JSON import/export, and local model install/migrate are tracked on
`AppModel` (`activities`, `ingestStatus`, `hygieneStatus`, `embeddingStatus`)
and rendered by
`ActivityRail`, a glass card pinned to the bottom of `DetailPane` (never under
the toolbar or over the sidebar). A job's row is hidden while its own panel
(Ingest, Hygiene, Storage & Models) is open, since that panel already shows
progress and Cancel. Closing a panel never cancels the job
or hides progress. The rail exposes **Cancel** (cooperative: sidecar
`/ingest/cancel` + `/hygiene/cancel`, import batch boundary) and **Show/Review**
to reopen the panel. There is no pause primitive — cancel keeps already-saved
work (ingest ledger / partial hygiene report / imported batches); re-running
continues from remaining work. Ingest state is
`idle | running | done | failed | cancelled`. Local model jobs cannot be
cancelled. Terminal chips auto-dismiss after ~12s except export, whose result
and Finder action remain until dismissed. Export copies the counted JSONL stream
to a same-volume temporary file and validates completion before replacing the
destination. Cancellation or a broken stream must preserve an existing file.
Import replaces memories by ID, so never send a record whose attachment could
not be read: report it as failed instead.

## Build note

Swift 5.9+ toolchain (Xcode **or** CommandLineTools — no full Xcode needed),
Apple Silicon/arm64, macOS 13 minimum. From `packages/app`:
`bash macos/build-app.sh` → `build/Gemdex Memory.app`
(binary at `Contents/MacOS/GemdexMemory`). `--with-sidecar` bundles Node + the
sidecar; `GEMDEX_SPARKLE=1` links Sparkle (needs `third_party/sparkle`);
`--out <dir>` / `APP_VERSION` override output dir / version. Dev trick: run the
binary directly (not `open`) against a local sidecar build with
`GEMDEX_SERVE_CMD=/abs/path/to/packages/mcp/dist/index.js`.

## Gotchas / invariants

- Apple-Silicon (arm64) only; deployment target macOS 13.
- All app↔sidecar traffic is localhost-only **and** tokened (`X-Gemdex-Token`).
- Sidebar search is two-tier — `visibleMemories` filters loaded titles while
  typing; pressing Return runs semantic free-text recall via `POST /recall`
  (`AppModel.runSearch` → `searchState`), listing the parent-document hybrid
  ranking. Editing or clearing the query returns to the local title filter.
  **Search by file…** sets `AppModel.searchFile` (image/audio/video only) and
  runs recall with it as an attachment plus any typed text as `query`; while a
  file is active, editing the text does not drop results (Return re-runs) and
  the chip's clear button removes the file.
- The sidecar child is killed on app quit and must never outlive the app.
- Sidecar bootstrap downloads happen **only** through explicit
  `bootstrap(install: true)`; MLX runtime/model downloads separately require the
  confirmed install action in Setup or Storage & Models. Neither happens
  silently.
- Attachments are created and edited from the editor (Attach…). The open
  panels are deliberately not type-filtered: `MediaTypes.rejection(for:)`
  refuses unsupported extensions (PDF gets its own "not supported locally"
  message) with an inline explanation instead of greying files out. Per-memory
  counts, per-file size and audio length limits are enforced by the sidecar
  (400) and its message is shown as-is. One request body is capped at 256 MiB
  and attachments travel as base64, so `EditorModel` checks the total
  (`MediaTypes.requestSizeProblem`) before sending; a sidecar 413 is also
  shown as a readable message. Previews load bytes via
  `GET /memories/:id/attachments/:attachmentId` (audio/video go through a temp
  file for AVKit); a memory may be saved with no text when it has attachments.
- Sparkle/updater code is gated behind `#if SPARKLE_ENABLED`; dev/CI builds need
  no Sparkle framework.
- Release DMGs bundle their own Node runtime + sidecar under
  `Contents/Resources/{node,sidecar}`.

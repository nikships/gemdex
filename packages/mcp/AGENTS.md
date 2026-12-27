# gemdex-mcp

Local-only stdio MCP, CLI, and desktop sidecar. Core owns storage, embeddings,
inference, and shared data routes. Self-hosted agents use
[`mcp-http`](../mcp-http/AGENTS.md), a separate pool and transport.

## Entry points and ownership

| File | Responsibility |
|------|----------------|
| `src/index.ts` | Both `gemdex` and `gemdex-mcp` bins; help, serve, CLI, then stdio dispatch; seven tool schemas |
| `src/handlers.ts` | Tool validation/rendering, partial content edits, attachment resolution, stats and trust ranking |
| `src/tool-names.ts` | Positional tool tuple, append rather than reorder |
| `src/config.ts` | Local config and help text |
| `src/memory.ts` | `LocalMemoryBackend` with `MlxEmbedding` and legacy-index access |
| `src/local-model.ts` | Shared CLI/sidecar install, status, migration orchestration |
| `src/onboarding.ts` | Setup guidance returned before tool handlers when MLX is absent |
| `src/cli-config.ts` | Local settings, custom ingest folders, saved inference provider/model |
| `src/inference-settings.ts` | OpenRouter key (`.env`), key probe, cached model catalog; selected-provider models, pricing and digester shared by CLI and sidecar |
| `src/auto-ingest.ts` | Sidecar-owned auto-ingest scheduler (`autoIngest` in `config.json`) |
| `src/cli.ts` | `install`, `migrate`, `status`, `backfill-transcripts`, `ingest-history` |
| `src/serve.ts` | Loopback auth, configuration, model jobs, ingestion/hygiene routes |

`runCli` returns `null` for an unrecognized verb, falling through to MCP.
Add a verb to `CLI_COMMANDS` and its dispatch together. In stdio mode,
`console.log`/`console.warn` are redirected to stderr before other work.
Never write raw stdout in tool code. CLI output and the sidecar handshake run
outside the JSON-RPC mode.

`ClientConfigStore` preserves unknown configuration keys on rewrite. Keep that
behavior when editing ingest folders; do not delete settings owned by another
release. Its writes use temporary files and user-only permissions.

## Local model and migration

- `createMemoryBackend` always uses EmbeddingGemma 2 via MLX. There is no provider
  selector, API-key sentinel, or network storage configuration.
- Installation is explicit (`npx gemdex-mcp install`), Apple Silicon only,
  about 1.45 GB download (1.9 GB on disk) for managed Python, the full mlx-vlm
  runtime and pinned model weights. Normal inference
  never downloads. See [runtime constraints](../../docs/MLX_MODELS.md) before
  changing the installer.
- All seven tools remain discoverable before installation and return setup
  guidance without running handlers. Subsequent calls can see installation.
- On rollback from v1.0.53 reuse the full v1.0.52 install if present. `migrate` also repairs missing media rows in the current index using retained blobs, and re-embeds text rows whose vectors omit the title. Expose the distinct affected parent count as `legacyMemories`; `requiresReembedding` is true only for incompatible older indexes. Do not block text search or hygiene for either repair.
- **Upgrade from earlier releases:** `npx gemdex-mcp migrate` re-embeds the
  legacy `memories_mlx_bge_m3_8bit` (BGE-M3) and `memories` (Gemini) tables into
  `memories_mlx_embeddinggemma2_8bit`. Install the full runtime first if missing; install does not migrate.
  Recall and hygiene refuse to run while legacy rows remain; list/get/update/
  delete/export remain available once the model is installed. Preserve legacy
  attachment bytes and timestamps. Do not compare vectors across these tables.
- Attachments follow core's `LOCAL_ATTACHMENT_LIMITS`: images, audio and
  video are embedded (one row each); `.txt`, `.json`, `.jsonl`/`.ndjson` are
  non-embedded `file` blobs; PDFs are rejected. 100 MiB per file;
  `attachment-path.ts` stat-guards a `path` against that before reading it. A
  local `path` is preferred over inline base64 `data` + `mimeType`. `recall`
  accepts image/audio/video example files through the same resolver.

## Sidecar contract

Bind only `127.0.0.1`; emit `PORT=<n> TOKEN=<hex>` once on stdout.
`runServe` creates a random per-launch token, checked with `timingSafeEqual`.
Check Origin before routing (`GEMDEX_WEBVIEW_ORIGIN`, default `zero://app`;
absent Origin allowed), then preflight, public probes, and the token gate.
Do not treat Origin as a replacement for token authentication.

| Method | Path | Token | Behavior |
|--------|------|-------|----------|
| GET | `/health` | no | `{ok:true}` |
| GET | `/config` | no | `{configured, embedding, claudeCode, inference:{provider, status, message?, model}}` |
| POST | `/config/check` | no | Await a fresh probe of the selected provider, return config |
| GET | `/settings/embedding` | yes | Status, including `legacyMemories` when available |
| POST | `/settings/embedding/install` | yes | Explicit async install, 202 |
| POST | `/settings/embedding/migrate` | yes | Explicit async migration, 202 |
| GET | `/settings/inference` | yes | Provider, readiness, effective model, pricing, concurrency, `claudeCode`, `openrouter` (key hint only) |
| PUT | `/settings/inference` | yes | `{provider?, openrouterApiKey?, openrouterModel?}`; validates, then saves; 400 on rejected key/unknown model |
| POST | `/settings/inference/test` | yes | One tiny structured call; `{ok, model, latencyMs, costUsd?}` or `{ok:false, error}`, always 200 |
| GET | `/settings/inference/models` | yes | OpenRouter structured-output catalog (1 h cache), `defaultModel`; 502 when unreachable |
| GET | `/settings/auto-ingest` | yes | [Auto-ingest](#auto-ingest) settings and scheduler state |
| PUT | `/settings/auto-ingest` | yes | `{enabled?, intervalMinutes?, since?}`; 400 on invalid values, else the GET body |
| GET | `/export.jsonl` | yes | Stream the mounted library as `application/x-ndjson`; `X-Gemdex-Memory-Count` is its decimal parent count, including zero |
| GET | `/ingest/sources` | yes | Presets, custom folders, models, readiness |
| POST / DELETE | `/ingest/folders` | yes | Add/remove `{path}` |
| POST | `/ingest/scan` | yes | Scan `{sources}`, return estimate |
| POST | `/ingest/start` | yes | Start `{sources, model?, files?, since?}`; intersect filters with new eligible files |
| GET | `/ingest/status` | yes | Progress, with `trigger: manual \| auto` once a run has started |
| POST | `/ingest/cancel` | yes | Cooperative cancel |
| GET | `/hygiene/report` | yes | Report, models, pricing, readiness |
| POST | `/hygiene/scan` | yes | Local clustering, optional `{threshold}` |
| POST | `/hygiene/start` | yes | Judge clusters, optional `{model, threshold, clusterIds}` |
| GET | `/hygiene/status` | yes | Progress |
| POST | `/hygiene/cancel` | yes | Cooperative cancel |
| POST | `/hygiene/apply` | yes | Delete human-approved `{ids, scannedAt?}`; desktop passes the report timestamp to verify findings, attachments and group member versions before each batch |
| POST | `/hygiene/dismiss` | yes | Dismiss `{clusterIds}` |

Poll `GET /settings/embedding` for install/migration jobs. Status is
`not-installed | installed | installing | migrating | error`, with optional
`message`, `completed`, `total`, `legacyMemories`, `requiresReembedding`. A concurrent model job
returns 409; migration before installation returns 400.

`configured` means the store is mounted, not that inference or migration is
ready. Until installation, routes after model settings return
`503 {needsInstall:true, error}`; `/settings/inference*` stay available.
Inference readiness follows the selected provider (`inference.provider`,
default `claude-code`): Claude Code is
`checking | ready | missing | unauthenticated | error`; OpenRouter is
`checking | ready | needs-key | unauthenticated | error` from a `GET /api/v1/key`
probe. Ingest/hygiene start returns 400 unless the selected provider is ready
(and, for OpenRouter, a given `model` is in the catalog), and 409 for an
already-running job. `models`, `pricingAsOf`, `ingestReady`/`hygieneReady` and
scan `estimates` describe the selected provider's model. Their OpenRouter
pricing waits at most `PRICING_CATALOG_TIMEOUT_MS` (3 s) for the catalog, then
answers unpriced (empty OpenRouter `estimates`, no `pricing`) while the fetch
continues and fills the cache; `/settings/inference/models` waits for it.

### Auto-ingest

`AutoIngestScheduler` (`src/auto-ingest.ts`) ingests new sessions on a timer.
`config.json` holds `autoIngest: {enabled, intervalMinutes, since}`
(interval a whole number 15–1440, default 60; `since` epoch ms). Enabling sets
`since` to now unless the request gives one, so the backlog is never ingested.
`GET|PUT /settings/auto-ingest` return
`{enabled, intervalMinutes, since?, running, lastRunAt?, nextRunAt?, lastSaved?, lastFailed?, lastError?, pendingCount?}`;
`pendingCount` (enabled only) describes the last check. Polling status must not scan folders or call the provider. Changing the inference provider or model disables the schedule.

`runServe` arms the first tick 30 s after start (and `PUT` 30 s after
enabling), then every interval. A tick skips while the shared
`IngestManager` is running; otherwise it requires a mounted store and a ready
provider (`requireInferenceReady`), scans every existing preset folder plus
custom folders, keeps sessions with `lastTs ?? mtimeMs >= since`, and calls
`run({folders, files, since, trigger:'auto'})`. Failures go to `lastError` and
never throw; a manual start during an auto run gets the usual 409. Timers are
`unref()`'d and stopped on shutdown; tests inject `autoIngestOptions`
(clock, timers, folders) and must not rely on real time.

Data routes delegate to core: `GET|POST /memories`,
`GET|PUT|PATCH|DELETE /memories/:id`,
`GET /memories/:id/attachments/:attachmentId`,
`PATCH /memories/:id/attachments`, `POST /recall`, `GET /export`,
`POST /import`. `POST /recall` takes a text `query` and/or media
`attachments`. Body limits are 50 MiB by default and
`LOCAL_ATTACHMENT_BODY_LIMIT` (256 MiB) for attachment-bearing core routes;
oversize is 413, invalid JSON 400.

Use the sidecar-only `/export.jsonl` for desktop backups. Each portable record ends in LF, including the last; an empty library sends no bytes. Include configured legacy indexes once per parent. On a missing or incomplete blob, interrupt the transfer. Clients should replace their destination only after a successful transfer with the advertised number of complete records. Keep `GET /export` and BYOI `/v1/export` as JSON `{records}`.

The backup holds the library write lock to keep metadata and blob bytes consistent. Sidecar writes queue; other processes must retry. Release the backup's own lock on disconnect or ordinary app quit. Interrupted mutations retain their existing crash-recovery rules.

## Inference and ingestion

Local ingestion and hygiene default to core's `ClaudeCodeRunner`. The
sidecar can instead use `OpenRouterRunner` with the user's key: the provider
and model live under `inference` in `config.json`, the key as
`OPENROUTER_API_KEY` in `.env`; never return the key over HTTP. `serve.ts`
injects provider-aware `createDigester`/`createJudge` into the managers. The
CLI (`ingest-history`, `status`) uses the same saved provider through
`inference-settings.ts`; with Claude Code selected its behavior is unchanged.
Tests inject `checkClaudeCode` and `fetch` into `runCli`. Read
[core instructions](../core/AGENTS.md#inference-and-ingestion) before changing
process isolation, model selection, or readiness. Inject readiness, runners
(`claudeCodeRunner`) and `fetch` in tests rather than launching the user's CLI
or calling OpenRouter.

History ingestion is permanently new-sessions-only. Changed ledger-known
sessions appear in diagnostics but cannot be selected for digestion. No batch
job/collect path exists. `backfill-transcripts` uses list + per-id get, not
`exportAll` (large inline transcripts can exceed V8 string limits).

## Tool invariants

- Handlers return readable `{content, isError:true}` on failure, never throw
  through the protocol.
- `recall(query?, attachments?)` returns a fixed top-10 title index, never
  bodies; at least one of the two is required.
- `read_attachment` returns PNG/JPEG/WebP/GIF images up to 5 MB as an MCP
  `image` block after the text header; other binary media stays base64 text. `get_memory(id)` opens the full parent and increments recall stats.
- `update_memory` preserves omitted fields; `attachments:[]` clears them.
  `edits` and full `content` are mutually exclusive. Literal edits are applied
  after get, then update, so this read-modify-write is last-write-wins.
- `report_outcome` validates the id with get before touching the stats ledger.
  Stats failures degrade gracefully rather than breaking memory operations.
- `GEMDEX_TRUST_RANKING=true` over-fetches, applies a multiplier in `[0.6,1.4]`,
  reorders and slices to 10. Off means backend order unchanged. Core ranking
  stays pure relevance.
- Save-time similarity is core's responsibility; render `SaveResult.similar`
  without running detection again.
- `delete_memory` checks existence, deletes, then best-effort clears stats.
  Prefer updates for corrections; confirm with the user when deletion intent
  is unclear. Do not mirror delete into HTTP MCP automatically.

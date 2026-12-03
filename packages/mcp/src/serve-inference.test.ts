import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { OPENROUTER_DEFAULT_MODEL } from "gemdex-core";
import type { ClaudeCodeReadiness, FetchLike, ImportRecordsResult, IngestProgress, MemoryBackend, MemoryExportRecord } from "gemdex-core";
import { ClientConfigStore } from "./cli-config.js";
import { createConfig } from "./config.js";
import { OPENROUTER_KEY_ENV, OpenRouterService } from "./inference-settings.js";
import { createServer, ServeContext } from "./serve.js";

const TOKEN = "inference-test-token";
const READY: ClaudeCodeReadiness = { status: "ready", version: "2.1.0", checkedAt: 1 };
const GOOD_KEY = "sk-or-v1-0123456789abcdef0123456789abcdef2e6a";
const BAD_KEY = "sk-or-v1-rejected-key-000000000000";

interface FakeOpenRouter {
    fetch: FetchLike;
    /** Parsed request bodies sent to /chat/completions. */
    completions: Array<Record<string, unknown>>;
    keyChecks: number;
    catalogFetches: number;
    /** When set, every call fails at the network level. */
    offline: boolean;
    /** Structured answer for the next completions; defaults by schema name. */
    answer?: unknown;
}

const CATALOG = {
    data: [
        {
            id: OPENROUTER_DEFAULT_MODEL,
            name: "Google: Gemini 3.5 Flash Lite",
            context_length: 1048576,
            pricing: { prompt: "0.0000003", completion: "0.0000025" },
            supported_parameters: ["response_format", "structured_outputs"],
        },
        {
            id: "openai/gpt-6-luna",
            name: "OpenAI: GPT-6 Luna",
            context_length: 1050000,
            pricing: { prompt: "0.0000001", completion: "0.0000005" },
            supported_parameters: ["response_format", "structured_outputs"],
        },
        { id: "x/no-json", name: "X", context_length: 1000, pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"] },
    ],
};

function fakeOpenRouter(): FakeOpenRouter {
    const state: FakeOpenRouter = { completions: [], keyChecks: 0, catalogFetches: 0, offline: false, fetch: async () => new Response() };
    state.fetch = async (url, init = {}) => {
        if (state.offline) throw new TypeError("fetch failed");
        const auth = (init.headers as Record<string, string> | undefined)?.Authorization;
        const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
        if (url.endsWith("/models")) {
            state.catalogFetches += 1;
            return json(200, CATALOG);
        }
        if (url.endsWith("/key")) {
            state.keyChecks += 1;
            if (auth !== `Bearer ${GOOD_KEY}`) return json(401, { error: { code: 401, message: "User not found." } });
            return json(200, { data: { label: "sk-or-v1-012...e6a", usage: 1.5, limit: 50, limit_remaining: 48.5, is_free_tier: false } });
        }
        if (url.endsWith("/chat/completions")) {
            if (auth !== `Bearer ${GOOD_KEY}`) return json(401, { error: { code: 401, message: "User not found." } });
            const body = JSON.parse(init.body as string) as Record<string, any>;
            state.completions.push(body);
            const name = body.response_format.json_schema.name;
            const output = state.answer ?? (name === "session_digest"
                ? { title: "Notarize the release", what_was_done: "Submitted and stapled.", how_to_reproduce: [], tools_and_services: [], credentials_and_config: [], gotchas: [] }
                : { ok: true });
            return json(200, {
                model: body.model,
                choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(output) } }],
                usage: { prompt_tokens: 20, completion_tokens: 5, cost: 0.00002 },
            });
        }
        return json(404, { error: { message: "not found" } });
    };
    return state;
}

class RecordingStore {
    imported: MemoryExportRecord[] = [];
    async importRecords(records: MemoryExportRecord[]): Promise<ImportRecordsResult> {
        this.imported.push(...records);
        return { imported: records.length, failed: 0, errors: [] };
    }
}

let tmpDir: string;
let savedHome: string | undefined;

before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gemdex-serve-inference-"));
    // The ingest ledger and hygiene report default to ~/.gemdex; keep them here.
    savedHome = process.env.HOME;
    process.env.HOME = tmpDir;
    delete process.env[OPENROUTER_KEY_ENV];
});

after(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

interface Harness {
    base: string;
    ctx: ServeContext;
    openrouter: FakeOpenRouter;
    configStore: ClientConfigStore;
    close: () => Promise<void>;
}

async function startServer(overrides: Partial<ServeContext> = {}): Promise<Harness> {
    const root = fs.mkdtempSync(path.join(tmpDir, "root-"));
    const configStore = new ClientConfigStore({ rootDir: root });
    const openrouter = fakeOpenRouter();
    const ctx: ServeContext = {
        config: createConfig(() => undefined),
        store: new RecordingStore() as unknown as MemoryBackend,
        token: TOKEN,
        clientConfigStore: configStore,
        isModelInstalled: () => true,
        claudeCode: READY,
        checkClaudeCode: async () => READY,
        fetch: openrouter.fetch,
        ...overrides,
    };
    const server = createServer(ctx);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
        base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        ctx,
        openrouter,
        configStore,
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

function call(h: Harness, method: string, route: string, body?: unknown): Promise<Response> {
    return fetch(`${h.base}${route}`, {
        method,
        headers: { "Content-Type": "application/json", "X-Gemdex-Token": TOKEN },
        ...(body !== undefined && { body: JSON.stringify(body) }),
    });
}

async function json(res: Response): Promise<any> {
    return res.json();
}

test("inference settings routes require the token", async () => {
    const h = await startServer();
    try {
        for (const [method, route] of [
            ["GET", "/settings/inference"],
            ["PUT", "/settings/inference"],
            ["POST", "/settings/inference/test"],
            ["GET", "/settings/inference/models"],
        ]) {
            assert.equal((await fetch(`${h.base}${route}`, { method })).status, 401, `${method} ${route}`);
        }
    } finally {
        await h.close();
    }
});

test("GET /settings/inference defaults to Claude Code and makes no network call", async () => {
    const h = await startServer({ store: null, isModelInstalled: () => false });
    try {
        const res = await call(h, "GET", "/settings/inference");
        assert.equal(res.status, 200);
        assert.deepEqual(await json(res), {
            provider: "claude-code",
            status: "ready",
            model: "haiku",
            pricing: { inputUsdPerMTok: 1, outputUsdPerMTok: 5 },
            concurrency: 4,
            claudeCode: READY,
            openrouter: { hasKey: false, model: OPENROUTER_DEFAULT_MODEL, defaultModel: OPENROUTER_DEFAULT_MODEL },
        });
        assert.equal(h.openrouter.catalogFetches + h.openrouter.keyChecks, 0);
    } finally {
        await h.close();
    }
});

test("PUT /settings/inference validates before writing anything", async () => {
    const h = await startServer();
    try {
        const cases: Array<[unknown, RegExp]> = [
            [{ provider: "gemini" }, /'provider' must be one of: claude-code, openrouter/],
            [{ openrouterModel: "x/no-json" }, /no structured-output model "x\/no-json"/],
            [{ openrouterModel: 5 }, /'openrouterModel' must be a string/],
            [{ openrouterApiKey: 7 }, /'openrouterApiKey' must be a string or null/],
            [{ openrouterApiKey: "sk-or has space" }, /cannot contain spaces/],
            [{ provider: "openrouter", openrouterApiKey: BAD_KEY }, /OpenRouter rejected this API key/],
        ];
        for (const [body, pattern] of cases) {
            const res = await call(h, "PUT", "/settings/inference", body);
            assert.equal(res.status, 400, JSON.stringify(body));
            assert.match((await json(res)).error, pattern);
        }
        assert.equal(fs.existsSync(h.configStore.configPath), false);
        assert.equal(fs.existsSync(h.configStore.envPath), false);
    } finally {
        await h.close();
    }
});

test("PUT /settings/inference saves provider, model and key without echoing the key", async () => {
    const h = await startServer();
    try {
        fs.mkdirSync(h.configStore.rootDir, { recursive: true });
        fs.writeFileSync(h.configStore.configPath, JSON.stringify({ version: 1, remotes: { keep: true }, ingestFolders: ["/tmp/a"] }));
        const res = await call(h, "PUT", "/settings/inference", {
            provider: "openrouter",
            openrouterApiKey: ` ${GOOD_KEY} `,
            openrouterModel: "openai/gpt-6-luna",
        });
        assert.equal(res.status, 200);
        const text = await res.text();
        assert.doesNotMatch(text, new RegExp(GOOD_KEY));
        assert.deepEqual(JSON.parse(text), {
            provider: "openrouter",
            status: "ready",
            message: "Key sk-or-v1-012...e6a",
            model: "openai/gpt-6-luna",
            pricing: { inputUsdPerMTok: 0.1, outputUsdPerMTok: 0.5 },
            concurrency: 8,
            claudeCode: READY,
            openrouter: {
                hasKey: true,
                keyHint: "sk-or-…2e6a",
                model: "openai/gpt-6-luna",
                defaultModel: OPENROUTER_DEFAULT_MODEL,
                keyInfo: { label: "sk-or-v1-012...e6a", usageUsd: 1.5, limitUsd: 50, limitRemainingUsd: 48.5, isFreeTier: false },
            },
        });
        const saved = JSON.parse(fs.readFileSync(h.configStore.configPath, "utf8"));
        assert.deepEqual(saved, {
            version: 1,
            remotes: { keep: true },
            ingestFolders: ["/tmp/a"],
            inference: { provider: "openrouter", openrouterModel: "openai/gpt-6-luna" },
        });
        assert.equal(fs.readFileSync(h.configStore.envPath, "utf8"), `${OPENROUTER_KEY_ENV}=${GOOD_KEY}\n`);
        assert.equal(fs.statSync(h.configStore.envPath).mode & 0o777, 0o600);

        // /config reports the selected provider; claudeCode is unchanged.
        const config = await json(await fetch(`${h.base}/config`));
        assert.deepEqual(config.inference, { provider: "openrouter", status: "ready", message: "Key sk-or-v1-012...e6a", model: "openai/gpt-6-luna" });
        assert.deepEqual(config.claudeCode, READY);

        // '' resets the model; null clears the key.
        await call(h, "PUT", "/settings/auto-ingest", { enabled: true });
        const cleared = await json(await call(h, "PUT", "/settings/inference", { openrouterModel: "", openrouterApiKey: null }));
        assert.equal((await json(await call(h, "GET", "/settings/auto-ingest"))).enabled, false,
            "an automatic run must not use a newly selected model without opt-in");
        assert.equal(cleared.status, "needs-key");
        assert.equal(cleared.model, OPENROUTER_DEFAULT_MODEL);
        assert.equal(cleared.openrouter.hasKey, false);
        assert.equal(cleared.openrouter.keyHint, undefined);
        assert.doesNotMatch(fs.readFileSync(h.configStore.envPath, "utf8"), /OPENROUTER/);
        assert.deepEqual(h.configStore.getInferenceSettings(), { provider: "openrouter" });
    } finally {
        await h.close();
    }
});

test("a saved key is probed on demand and POST /config/check waits for it", async () => {
    const h = await startServer();
    try {
        h.configStore.setInferenceSettings({ provider: "openrouter" });
        h.configStore.setEnv(OPENROUTER_KEY_ENV, BAD_KEY);
        const first = await json(await fetch(`${h.base}/config`));
        assert.equal(first.inference.status, "checking");
        const checked = await json(await fetch(`${h.base}/config/check`, { method: "POST" }));
        assert.equal(checked.inference.status, "unauthenticated");
        assert.match(checked.inference.message, /rejected the saved API key/);
        // One on-demand probe from GET /config, one fresh re-probe from /config/check.
        assert.equal(h.openrouter.keyChecks, 2);
    } finally {
        await h.close();
    }
});

test("GET /settings/inference/models lists structured-output models, cached, and 502s when unreachable", async () => {
    const h = await startServer();
    try {
        const body = await json(await call(h, "GET", "/settings/inference/models"));
        assert.equal(body.defaultModel, OPENROUTER_DEFAULT_MODEL);
        assert.equal(typeof body.fetchedAt, "number");
        assert.deepEqual(body.models.map((m: any) => m.id), [OPENROUTER_DEFAULT_MODEL, "openai/gpt-6-luna"]);
        assert.deepEqual(body.models[0], {
            id: OPENROUTER_DEFAULT_MODEL, name: "Google: Gemini 3.5 Flash Lite", contextLength: 1048576, inputUsdPerMTok: 0.3, outputUsdPerMTok: 2.5,
        });
        await call(h, "GET", "/settings/inference/models");
        assert.equal(h.openrouter.catalogFetches, 1);
    } finally {
        await h.close();
    }
    const offline = await startServer();
    try {
        offline.openrouter.offline = true;
        const res = await call(offline, "GET", "/settings/inference/models");
        assert.equal(res.status, 502);
        assert.match((await json(res)).error, /Could not reach OpenRouter/);
    } finally {
        await offline.close();
    }
});

test("POST /settings/inference/test runs one structured call and reports failures as ok:false", async () => {
    const h = await startServer();
    try {
        await call(h, "PUT", "/settings/inference", { provider: "openrouter", openrouterApiKey: GOOD_KEY });
        const ok = await json(await call(h, "POST", "/settings/inference/test"));
        assert.equal(ok.ok, true);
        assert.equal(ok.model, OPENROUTER_DEFAULT_MODEL);
        assert.equal(ok.costUsd, 0.00002);
        assert.equal(typeof ok.latencyMs, "number");
        assert.equal(h.openrouter.completions[0].model, OPENROUTER_DEFAULT_MODEL);

        h.openrouter.offline = true;
        const failed = await call(h, "POST", "/settings/inference/test");
        assert.equal(failed.status, 200);
        assert.deepEqual(await json(failed), { ok: false, error: "Could not reach OpenRouter: fetch failed" });
    } finally {
        await h.close();
    }
});

test("POST /settings/inference/test uses the injected Claude Code runner when Claude Code is selected", async () => {
    const requests: unknown[] = [];
    const h = await startServer({
        claudeCodeRunner: { runStructured: async (request) => { requests.push(request); return { output: { ok: true }, models: ["claude-haiku-5"] }; } },
    });
    try {
        const body = await json(await call(h, "POST", "/settings/inference/test"));
        assert.equal(body.ok, true);
        assert.equal(body.model, "claude-haiku-5");
        assert.equal((requests[0] as any).model, "haiku");
    } finally {
        await h.close();
    }
});

test("ingest and hygiene start are gated on the selected provider", async () => {
    const h = await startServer();
    try {
        h.configStore.setInferenceSettings({ provider: "openrouter" });
        const sources = [{ source: "custom", path: path.join(tmpDir, "none") }];
        const ingest = await call(h, "POST", "/ingest/start", { sources });
        assert.equal(ingest.status, 400);
        assert.equal((await json(ingest)).error, "Chat-history ingestion needs an OpenRouter API key. Add one in Settings.");
        const sourcesSummary = await json(await call(h, "GET", "/ingest/sources"));
        assert.equal(sourcesSummary.ingestReady, false);

        h.configStore.setEnv(OPENROUTER_KEY_ENV, BAD_KEY);
        const rejected = await call(h, "POST", "/ingest/start", { sources });
        assert.equal(rejected.status, 400);
        assert.match((await json(rejected)).error, /^Chat-history ingestion cannot use OpenRouter\. OpenRouter rejected the saved API key/);

        h.configStore.setEnv(OPENROUTER_KEY_ENV, GOOD_KEY);
        await fetch(`${h.base}/config/check`, { method: "POST" });
        const unknownModel = await call(h, "POST", "/ingest/start", { sources, model: "x/no-json" });
        assert.equal(unknownModel.status, 400);
        assert.match((await json(unknownModel)).error, /no structured-output model "x\/no-json"/);
    } finally {
        await h.close();
    }
});

test("ingestion runs through OpenRouter with catalog-priced estimates and models", async () => {
    const sessions = path.join(tmpDir, "or-sessions");
    const text = "Configure code signing for the release build and staple the notarization ticket. ".repeat(4);
    fs.mkdirSync(sessions, { recursive: true });
    const file = path.join(sessions, "delta.jsonl");
    fs.writeFileSync(file, [
        { type: "user", sessionId: "delta", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: text } },
        { type: "assistant", sessionId: "delta", timestamp: "2026-01-01T00:01:00Z", message: { role: "assistant", content: [{ type: "text", text }] } },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(file, old, old);

    const store = new RecordingStore();
    const h = await startServer({ store: store as unknown as MemoryBackend });
    try {
        await call(h, "PUT", "/settings/inference", { provider: "openrouter", openrouterApiKey: GOOD_KEY });
        const sourcesSummary = await json(await call(h, "GET", "/ingest/sources"));
        assert.equal(sourcesSummary.ingestReady, true);
        assert.deepEqual(sourcesSummary.models, [{
            model: OPENROUTER_DEFAULT_MODEL,
            description: "Google: Gemini 3.5 Flash Lite via OpenRouter",
            inputUsdPerMTok: 0.3,
            outputUsdPerMTok: 2.5,
            isDefault: true,
        }]);
        assert.match(sourcesSummary.pricingAsOf, /^\d{4}-\d{2}-\d{2}$/);
        const report = await json(await call(h, "GET", "/hygiene/report"));
        assert.deepEqual(report.models, sourcesSummary.models);
        assert.equal(report.hygieneReady, true);

        const sources = [{ source: "custom", path: sessions }];
        const scan = await json(await call(h, "POST", "/ingest/scan", { sources }));
        assert.equal(scan.pendingCount, 1);
        const expectedUsd = Number(((scan.estimatedInputTokens * 0.3 + scan.estimatedOutputTokens * 2.5) / 1_000_000).toFixed(4));
        assert.deepEqual(scan.estimates, [{ model: OPENROUTER_DEFAULT_MODEL, usd: expectedUsd }]);

        const started = await call(h, "POST", "/ingest/start", { sources, model: "openai/gpt-6-luna" });
        assert.equal(started.status, 200);
        let status: IngestProgress | undefined;
        for (let i = 0; i < 200; i++) {
            status = await json(await call(h, "GET", "/ingest/status"));
            if (status?.state === "done" || status?.state === "failed") break;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(status?.state, "done");
        assert.equal(status?.processed, 1);
        assert.deepEqual(h.openrouter.completions.map((body) => body.model), ["openai/gpt-6-luna"]);
        const sent = h.openrouter.completions[0] as any;
        assert.equal(sent.response_format.json_schema.strict, true);
        assert.deepEqual(sent.provider, { require_parameters: true });
        assert.deepEqual(store.imported.map((record) => record.id), ["chat:custom:delta"]);
        assert.equal(store.imported[0].title, "Notarize the release");
    } finally {
        await h.close();
    }
});

test("pricing routes answer without prices when the catalog is slow, and the background fetch fills the cache", async () => {
    const h = await startServer();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slowFetch: FetchLike = async (url, init) => {
        if (url.endsWith("/models")) await gate;
        return h.openrouter.fetch(url, init);
    };
    h.ctx.openRouter = new OpenRouterService(h.configStore, { fetch: slowFetch, pricingTimeoutMs: 50 });
    try {
        h.configStore.setInferenceSettings({ provider: "openrouter" });
        h.configStore.setEnv(OPENROUTER_KEY_ENV, GOOD_KEY);
        const started = Date.now();
        const sources = await json(await call(h, "GET", "/ingest/sources"));
        assert.equal(sources.models[0].description, `${OPENROUTER_DEFAULT_MODEL} via OpenRouter (pricing unavailable)`);
        const settings = await json(await call(h, "GET", "/settings/inference"));
        assert.equal(settings.pricing, undefined);
        const report = await json(await call(h, "GET", "/hygiene/report"));
        assert.deepEqual(report.models, sources.models);
        const scan = await json(await call(h, "POST", "/ingest/scan", { sources: [{ source: "custom", path: tmpDir }] }));
        assert.deepEqual(scan.estimates, []);
        assert.ok(Date.now() - started < 2_000, `routes waited ${Date.now() - started} ms`);

        release();
        await new Promise((resolve) => setTimeout(resolve, 20));
        const priced = await json(await call(h, "GET", "/settings/inference"));
        assert.deepEqual(priced.pricing, { inputUsdPerMTok: 0.3, outputUsdPerMTok: 2.5 });
        assert.equal(h.openrouter.catalogFetches, 1, "the slow fetch was shared and cached, not restarted");
    } finally {
        release();
        await h.close();
    }
});

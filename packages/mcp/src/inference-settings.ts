import {
    checkOpenRouterKey,
    ClaudeCodeDigester,
    DEFAULT_CLAUDE_MODEL,
    Digester,
    fetchOpenRouterModels,
    FetchLike,
    INFERENCE_MODELS,
    INFERENCE_PRICING_AS_OF,
    ModelCostEstimate,
    OPENROUTER_CONCURRENCY,
    StructuredDigester,
    StructuredRunner,
    OPENROUTER_CATALOG_TTL_MS,
    OPENROUTER_DEFAULT_MODEL,
    OpenRouterCatalog,
    OpenRouterError,
    OpenRouterKeyInfo,
    OpenRouterModel,
    openRouterKeyHint,
    OpenRouterRunner,
} from 'gemdex-core';
import { ClientConfigStore, INFERENCE_PROVIDERS, InferenceProvider, StoredInferenceSettings } from './cli-config.js';
import { errorMessage } from './errors.js';

/** `.env` name for the OpenRouter key; never returned over HTTP. */
export const OPENROUTER_KEY_ENV = 'OPENROUTER_API_KEY';

/**
 * Longest a pricing lookup waits for the OpenRouter catalog. Sources, hygiene
 * report, inference settings and scan estimates answer without prices after it.
 */
export const PRICING_CATALOG_TIMEOUT_MS = 3_000;

/** Readiness of one provider, as reported to the app. */
export type InferenceStatus = 'ready' | 'checking' | 'missing' | 'unauthenticated' | 'needs-key' | 'error';

export interface OpenRouterReadiness {
    status: Exclude<InferenceStatus, 'missing'>;
    message?: string;
    keyInfo?: OpenRouterKeyInfo;
    checkedAt?: number;
}

export interface OpenRouterServiceOptions {
    /** Injectable for tests; defaults to global fetch. */
    fetch?: FetchLike;
    now?: () => number;
    /** Overrides {@link PRICING_CATALOG_TIMEOUT_MS} (tests). */
    pricingTimeoutMs?: number;
}

/** Fields accepted by `PUT /settings/inference`. */
export interface InferenceSettingsUpdate {
    provider?: unknown;
    openrouterApiKey?: unknown;
    openrouterModel?: unknown;
}

/**
 * OpenRouter settings for the sidecar: saved provider/model, the key in
 * `~/.gemdex/.env`, a cached model catalog, and the key probe that serves as
 * readiness. One instance per sidecar.
 */
export class OpenRouterService {
    private readonly configStore: ClientConfigStore;
    private readonly fetchImpl?: FetchLike;
    private readonly now: () => number;
    readonly pricingTimeoutMs: number;
    private catalog?: OpenRouterCatalog;
    private catalogLoad?: Promise<OpenRouterCatalog>;
    private readiness?: OpenRouterReadiness;
    /** Key the current readiness describes; a different key needs a new probe. */
    private checkedKey?: string;
    private keyCheck?: Promise<void>;

    constructor(configStore: ClientConfigStore, options: OpenRouterServiceOptions = {}) {
        this.configStore = configStore;
        this.fetchImpl = options.fetch;
        this.now = options.now ?? Date.now;
        this.pricingTimeoutMs = options.pricingTimeoutMs ?? PRICING_CATALOG_TIMEOUT_MS;
    }

    settings(): StoredInferenceSettings {
        return this.configStore.getInferenceSettings();
    }

    provider(): InferenceProvider {
        return this.settings().provider ?? 'claude-code';
    }

    /** Saved OpenRouter model, else {@link OPENROUTER_DEFAULT_MODEL}. */
    model(): string {
        return this.settings().openrouterModel ?? OPENROUTER_DEFAULT_MODEL;
    }

    apiKey(): string | undefined {
        const key = this.configStore.getEnv(OPENROUTER_KEY_ENV)?.trim();
        return key && key.length > 0 ? key : undefined;
    }

    runner(): OpenRouterRunner {
        const apiKey = this.apiKey();
        if (!apiKey) throw new Error('Add an OpenRouter API key in Settings.');
        return new OpenRouterRunner({ apiKey, model: this.model(), ...(this.fetchImpl && { fetch: this.fetchImpl }) });
    }

    /** Structured-output models, fetched at most once per TTL (concurrent callers share a fetch). */
    async models(): Promise<OpenRouterCatalog> {
        if (this.catalog && this.now() - this.catalog.fetchedAt < OPENROUTER_CATALOG_TTL_MS) return this.catalog;
        this.catalogLoad ??= fetchOpenRouterModels({ ...(this.fetchImpl && { fetch: this.fetchImpl }), now: this.now })
            .then((catalog) => {
                this.catalog = catalog;
                return catalog;
            })
            .finally(() => { this.catalogLoad = undefined; });
        return this.catalogLoad;
    }

    /**
     * The catalog if it is cached or arrives within `timeoutMs`; otherwise the
     * stale cached catalog, or undefined. A slow fetch keeps running and fills
     * the cache for later calls. Used for pricing, which must never stall a route.
     */
    async modelsWithin(timeoutMs: number): Promise<OpenRouterCatalog | undefined> {
        const load = this.models().catch(() => undefined);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), timeoutMs);
            timer.unref();
        });
        try {
            return (await Promise.race([load, timeout])) ?? this.catalog;
        } finally {
            clearTimeout(timer);
        }
    }

    /** Catalog entry for `id`, or undefined when unknown or the catalog is unreachable. */
    async findModel(id: string): Promise<OpenRouterModel | undefined> {
        try {
            return (await this.models()).models.find((model) => model.id === id);
        } catch {
            return undefined;
        }
    }

    /** Throw when the catalog is reachable and does not list `id`. */
    async assertKnownModel(id: string): Promise<void> {
        let catalog: OpenRouterCatalog;
        try {
            catalog = await this.models();
        } catch {
            return; // Unreachable catalog: let the call itself report a bad id.
        }
        if (!catalog.models.some((model) => model.id === id)) {
            throw new Error(`OpenRouter has no structured-output model "${id}". Pick one from the model list.`);
        }
    }

    /** Current key readiness; starts a probe when the key changed or was never checked. */
    readinessState(): OpenRouterReadiness {
        const key = this.apiKey();
        if (!key) {
            return { status: 'needs-key', message: 'Add an OpenRouter API key in Settings.' };
        }
        if (this.checkedKey !== key || !this.readiness) {
            void this.check();
            return { status: 'checking' };
        }
        return this.readiness;
    }

    /** Probe the saved key (`GET /api/v1/key`); concurrent callers share one probe. */
    check(): Promise<void> {
        if (this.keyCheck) return this.keyCheck;
        const key = this.apiKey();
        if (!key) {
            this.readiness = undefined;
            this.checkedKey = undefined;
            return Promise.resolve();
        }
        const probe = this.probe(key).then((readiness) => {
            this.readiness = readiness;
            this.checkedKey = key;
        }).finally(() => {
            if (this.keyCheck === probe) this.keyCheck = undefined;
        });
        this.keyCheck = probe;
        return probe;
    }

    private async probe(key: string): Promise<OpenRouterReadiness> {
        const checkedAt = this.now();
        try {
            const keyInfo = await checkOpenRouterKey(key, this.fetchImpl ? { fetch: this.fetchImpl } : {});
            if (typeof keyInfo.limitRemainingUsd === 'number' && keyInfo.limitRemainingUsd <= 0) {
                return {
                    status: 'error',
                    message: 'This OpenRouter key has reached its spending limit. Raise the limit or use another key.',
                    keyInfo,
                    checkedAt,
                };
            }
            return { status: 'ready', ...(keyInfo.label && { message: `Key ${keyInfo.label}` }), keyInfo, checkedAt };
        } catch (error) {
            if (error instanceof OpenRouterError && error.status === 401) {
                return { status: 'unauthenticated', message: 'OpenRouter rejected the saved API key. Enter a new key in Settings.', checkedAt };
            }
            return { status: 'error', message: errorMessage(error), checkedAt };
        }
    }

    /**
     * Validate and apply a `PUT /settings/inference` body. Everything is
     * checked before anything is written, so a rejected request changes nothing.
     */
    async update(body: InferenceSettingsUpdate): Promise<void> {
        let provider: InferenceProvider | undefined;
        if (body.provider !== undefined) {
            provider = INFERENCE_PROVIDERS.find((candidate) => candidate === body.provider);
            if (!provider) throw new Error(`'provider' must be one of: ${INFERENCE_PROVIDERS.join(', ')}.`);
        }

        // '' resets the model to the default.
        let model: string | undefined | null;
        if (body.openrouterModel !== undefined) {
            if (typeof body.openrouterModel !== 'string') throw new Error("'openrouterModel' must be a string.");
            model = body.openrouterModel.trim() || null;
            if (model) await this.assertKnownModel(model);
        }

        // null or '' clears the key.
        let key: string | undefined | null;
        if (body.openrouterApiKey !== undefined) {
            if (process.env[OPENROUTER_KEY_ENV]) throw new Error('The launch environment supplies OPENROUTER_API_KEY. Change or unset it there, then reopen Gemdex.');
            if (body.openrouterApiKey !== null && typeof body.openrouterApiKey !== 'string') {
                throw new Error("'openrouterApiKey' must be a string or null.");
            }
            key = body.openrouterApiKey?.trim() || null;
            if (key && /\s/.test(key)) throw new Error('The OpenRouter API key cannot contain spaces or newlines.');
        }

        let probed: OpenRouterReadiness | undefined;
        if (key) {
            probed = await this.probe(key);
            if (probed.status === 'unauthenticated') {
                throw new Error('OpenRouter rejected this API key. Check that it was copied completely.');
            }
        }

        if (provider !== undefined || model !== undefined) {
            this.configStore.setInferenceSettings({
                ...(provider !== undefined && { provider }),
                ...(model !== undefined && { openrouterModel: model ?? undefined }),
            });
        }
        if (key) {
            this.configStore.setEnv(OPENROUTER_KEY_ENV, key);
            this.readiness = probed;
            this.checkedKey = key;
        } else if (key === null) {
            this.configStore.unsetEnv(OPENROUTER_KEY_ENV);
            this.readiness = undefined;
            this.checkedKey = undefined;
        }
    }

    /** Public, secret-free description for `GET /settings/inference`. */
    summary(): {
        hasKey: boolean;
        environmentKey?: boolean;
        keyHint?: string;
        model: string;
        defaultModel: string;
        keyInfo?: OpenRouterKeyInfo;
    } {
        const key = this.apiKey();
        const readiness = key ? this.readinessState() : undefined;
        return {
            hasKey: key !== undefined,
            ...(process.env[OPENROUTER_KEY_ENV] && { environmentKey: true }),
            ...(key && { keyHint: openRouterKeyHint(key) }),
            model: this.model(),
            defaultModel: OPENROUTER_DEFAULT_MODEL,
            ...(readiness?.keyInfo && { keyInfo: readiness.keyInfo }),
        };
    }
}

/** One model in the `/ingest/sources` + `/hygiene/report` shape. */
export interface ModelEntry {
    model: string;
    description: string;
    inputUsdPerMTok: number;
    outputUsdPerMTok: number;
    isDefault: boolean;
}

/** Claude Code's models at Anthropic API list price. */
export function claudeCodeModels(): ModelEntry[] {
    return Object.entries(INFERENCE_MODELS).map(([model, info]) => ({
        model,
        description: info.description,
        inputUsdPerMTok: info.inputUsdPerMTok,
        outputUsdPerMTok: info.outputUsdPerMTok,
        isDefault: model === DEFAULT_CLAUDE_MODEL,
    }));
}

/**
 * The selected provider's models with the date their prices were read.
 * OpenRouter prices come from the catalog, waiting at most
 * {@link OpenRouterService.pricingTimeoutMs}; `priced` is false without them.
 */
export async function selectedModels(
    service: OpenRouterService,
    id: string = service.model(),
): Promise<{ models: ModelEntry[]; pricingAsOf: string; priced: boolean }> {
    if (service.provider() !== 'openrouter') {
        return { models: claudeCodeModels(), pricingAsOf: INFERENCE_PRICING_AS_OF, priced: true };
    }
    const catalog = await service.modelsWithin(service.pricingTimeoutMs);
    const info = catalog?.models.find((model) => model.id === id);
    return {
        models: [{
            model: id,
            description: info ? `${info.name} via OpenRouter` : `${id} via OpenRouter (pricing unavailable)`,
            inputUsdPerMTok: info?.inputUsdPerMTok ?? 0,
            outputUsdPerMTok: info?.outputUsdPerMTok ?? 0,
            isDefault: true,
        }],
        pricingAsOf: new Date(catalog?.fetchedAt ?? Date.now()).toISOString().slice(0, 10),
        priced: info !== undefined,
    };
}

interface Estimated {
    estimatedInputTokens: number;
    estimatedOutputTokens: number;
    estimates: ModelCostEstimate[];
}

/**
 * Re-price token estimates for the selected provider's model. Core prices
 * Claude Code (Haiku list price); OpenRouter uses the catalog price, rounded
 * to four decimals because these models cost fractions of a cent. Without a
 * catalog price, OpenRouter estimates are empty.
 */
export async function withSelectedEstimates<T extends Estimated>(
    service: OpenRouterService,
    result: T,
    model: string = service.model(),
): Promise<T> {
    if (service.provider() !== 'openrouter') return result;
    const { models, priced } = await selectedModels(service, model);
    const estimates = priced
        ? models.map((entry) => ({
            model: entry.model,
            usd: Number(((result.estimatedInputTokens * entry.inputUsdPerMTok
                + result.estimatedOutputTokens * entry.outputUsdPerMTok) / 1_000_000).toFixed(4)),
        }))
        : [];
    return { ...result, estimates };
}

/** Digester for the selected provider (OpenRouter, else Claude Code with an optional injected runner). */
export function createSelectedDigester(
    service: OpenRouterService,
    model: string | undefined,
    claudeCodeRunner?: StructuredRunner,
): Digester {
    if (service.provider() === 'openrouter') {
        return new StructuredDigester({ runner: service.runner(), model: model ?? service.model(), concurrency: OPENROUTER_CONCURRENCY });
    }
    return new ClaudeCodeDigester({ model, ...(claudeCodeRunner && { runner: claudeCodeRunner }) });
}

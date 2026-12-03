import type { StructuredRequest, StructuredResult, StructuredRunner } from './structured-runner';

/**
 * Structured-output inference through OpenRouter with the user's own API key.
 * The alternative to {@link ClaudeCodeRunner} for local ingestion and hygiene
 * when Claude Code is not installed. Plain `fetch`, no SDK.
 *
 * Requests ask for strict JSON-schema output and set
 * `provider.require_parameters` so OpenRouter only routes to providers that
 * honor every parameter sent (structured output included). No sampling
 * parameters are sent, so reasoning models that reject `temperature` stay
 * routable.
 */

export const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';

/** Default structured-output model; pricing comes from the live catalog. */
export const OPENROUTER_DEFAULT_MODEL = 'google/gemini-3.5-flash-lite';

/** Parallel calls the managers run for OpenRouter (Claude Code uses their default four). */
export const OPENROUTER_CONCURRENCY = 8;

/** How long a fetched model catalog is reused. */
export const OPENROUTER_CATALOG_TTL_MS = 60 * 60_000;

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 15_000;

const ATTRIBUTION_HEADERS: Record<string, string> = {
    'HTTP-Referer': 'https://github.com/nikships/gemdex',
    'X-Title': 'Gemdex',
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** One OpenRouter model that supports structured output. Prices are USD per 1M tokens. */
export interface OpenRouterModel {
    id: string;
    name: string;
    contextLength: number;
    inputUsdPerMTok: number;
    outputUsdPerMTok: number;
}

export interface OpenRouterCatalog {
    models: OpenRouterModel[];
    fetchedAt: number;
}

/** `GET /api/v1/key` details, with credits in USD. */
export interface OpenRouterKeyInfo {
    label?: string;
    usageUsd?: number;
    limitUsd?: number | null;
    limitRemainingUsd?: number | null;
    isFreeTier?: boolean;
}

/** Thrown for HTTP failures; `status` lets callers tell a bad key from an outage. */
export class OpenRouterError extends Error {
    constructor(message: string, readonly status?: number) {
        super(message);
        this.name = 'OpenRouterError';
    }
}

/** Short, single-line text safe to put in an error message. */
function brief(text: string, max = 300): string {
    const line = text.replace(/\s+/g, ' ').trim();
    return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** Message from an OpenRouter error body (`{error:{message, metadata:{raw}}}`), if any. */
function errorBodyMessage(body: unknown): string {
    if (!body || typeof body !== 'object') return '';
    const error = (body as Record<string, unknown>).error;
    if (typeof error === 'string') return brief(error);
    if (!error || typeof error !== 'object') return '';
    const record = error as Record<string, unknown>;
    const message = typeof record.message === 'string' ? record.message : '';
    const metadata = record.metadata && typeof record.metadata === 'object'
        ? record.metadata as Record<string, unknown>
        : undefined;
    const raw = typeof metadata?.raw === 'string' ? metadata.raw : '';
    const provider = typeof metadata?.provider_name === 'string' ? metadata.provider_name : '';
    const detail = raw && raw !== message ? `${message}: ${raw}` : message;
    return brief(provider ? `${detail} (${provider})` : detail);
}

/** Readable error for a non-2xx OpenRouter response. */
function httpError(status: number, body: unknown, text: string): OpenRouterError {
    const detail = errorBodyMessage(body) || brief(text) || `HTTP ${status}`;
    if (status === 401) {
        return new OpenRouterError(`OpenRouter rejected the API key (${detail}). Check the key in Settings.`, status);
    }
    if (status === 402) {
        return new OpenRouterError(`OpenRouter account is out of credits (${detail}). Add credits at https://openrouter.ai/settings/credits.`, status);
    }
    if (status === 403) {
        return new OpenRouterError(`OpenRouter refused the request (${detail}).`, status);
    }
    if (status === 404) {
        return new OpenRouterError(`OpenRouter could not serve this model with structured output (${detail}).`, status);
    }
    if (status === 408) {
        return new OpenRouterError(`OpenRouter request timed out (${detail}).`, status);
    }
    if (status === 429) {
        return new OpenRouterError(`OpenRouter rate limit reached (${detail}). Try again shortly.`, status);
    }
    if (status >= 500) {
        return new OpenRouterError(`OpenRouter or the model provider failed (${status}: ${detail}).`, status);
    }
    return new OpenRouterError(`OpenRouter request failed (${status}: ${detail}).`, status);
}

interface FetchJsonOptions {
    method?: 'GET' | 'POST';
    apiKey?: string;
    body?: unknown;
    timeoutMs: number;
    signal?: AbortSignal;
}

async function fetchJson(fetchImpl: FetchLike, url: string, options: FetchJsonOptions): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, options.timeoutMs);
    const onAbort = () => controller.abort();
    if (options.signal?.aborted) controller.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
        let response: Response;
        let text: string;
        try {
            response = await fetchImpl(url, {
                method: options.method ?? 'GET',
                headers: {
                    ...ATTRIBUTION_HEADERS,
                    ...(options.apiKey && { Authorization: `Bearer ${options.apiKey}` }),
                    ...(options.body !== undefined && { 'Content-Type': 'application/json' }),
                },
                ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
                signal: controller.signal,
            });
            text = await response.text();
        } catch (error) {
            if (options.signal?.aborted) throw new OpenRouterError('OpenRouter call cancelled');
            if (timedOut) throw new OpenRouterError('OpenRouter call timed out');
            // undici reports the network cause (DNS, refused, TLS) on `cause`.
            const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
            const reason = cause instanceof Error ? cause.message : (error instanceof Error ? error.message : String(error));
            throw new OpenRouterError(`Could not reach OpenRouter: ${reason}`);
        }
        let body: unknown;
        try {
            body = text.length > 0 ? JSON.parse(text) : undefined;
        } catch {
            body = undefined;
        }
        if (!response.ok) throw httpError(response.status, body, text);
        if (body === undefined) {
            throw new OpenRouterError(`OpenRouter returned a non-JSON response: ${brief(text) || 'empty body'}`, response.status);
        }
        return body;
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
    }
}

function defaultFetch(): FetchLike {
    if (typeof fetch !== 'function') throw new Error('This Node.js runtime has no fetch; OpenRouter needs Node 18 or newer.');
    return fetch;
}

/**
 * Rewrite a JSON Schema for strict structured output: every object lists all
 * its properties as required and forbids extra ones. Optional fields become
 * required, so the model returns `""`/`[]` for them; the digest and judge
 * parsers already treat empty values as absent.
 */
export function toStrictJsonSchema(schema: unknown): Record<string, unknown> {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return {};
    const out: Record<string, unknown> = { ...(schema as Record<string, unknown>) };
    if (out.properties && typeof out.properties === 'object') {
        const properties = Object.fromEntries(
            Object.entries(out.properties as Record<string, unknown>).map(([name, child]) => [name, toStrictJsonSchema(child)]),
        );
        out.properties = properties;
        out.required = Object.keys(properties);
        out.additionalProperties = false;
    }
    if (out.items !== undefined) out.items = toStrictJsonSchema(out.items);
    return out;
}

/** Decode the assistant's JSON text, tolerating a Markdown code fence around it. */
export function parseJsonContent(content: string): unknown {
    const trimmed = content.trim();
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
    const text = fenced ? fenced[1] : trimmed;
    try {
        return JSON.parse(text);
    } catch {
        throw new OpenRouterError(`OpenRouter model returned invalid JSON: ${brief(text, 200) || 'empty response'}`);
    }
}

/** Text content of `choices[0].message.content` (string or content-part array). */
function messageText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string'
                ? (part as Record<string, string>).text
                : ''))
            .join('');
    }
    return '';
}

export interface OpenRouterRunnerOptions {
    apiKey: string;
    /** Model used when a request names none. */
    model?: string;
    timeoutMs?: number;
    fetch?: FetchLike;
    baseUrl?: string;
}

/** Runs OpenRouter chat-completion calls with strict JSON-schema output. Safe to share. */
export class OpenRouterRunner implements StructuredRunner {
    private readonly apiKey: string;
    private readonly model: string;
    private readonly timeoutMs: number;
    private readonly fetchImpl?: FetchLike;
    private readonly baseUrl: string;

    constructor(options: OpenRouterRunnerOptions) {
        if (!options.apiKey || options.apiKey.trim().length === 0) {
            throw new Error('OpenRouter needs an API key. Add one in Settings.');
        }
        this.apiKey = options.apiKey.trim();
        this.model = options.model ?? OPENROUTER_DEFAULT_MODEL;
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.fetchImpl = options.fetch;
        this.baseUrl = options.baseUrl ?? OPENROUTER_API_BASE;
    }

    async runStructured(request: StructuredRequest): Promise<StructuredResult> {
        const model = request.model ?? this.model;
        const body = {
            model,
            messages: [
                { role: 'system', content: request.systemPrompt },
                { role: 'user', content: request.prompt },
            ],
            response_format: {
                type: 'json_schema',
                json_schema: {
                    name: request.schemaName ?? 'response',
                    strict: true,
                    schema: toStrictJsonSchema(request.schema),
                },
            },
            provider: { require_parameters: true },
            usage: { include: true },
        };
        const response = await fetchJson(this.fetchImpl ?? defaultFetch(), `${this.baseUrl}/chat/completions`, {
            method: 'POST',
            apiKey: this.apiKey,
            body,
            timeoutMs: request.timeoutMs ?? this.timeoutMs,
            signal: request.signal,
        });
        return parseCompletion(response, model);
    }
}

function parseCompletion(response: unknown, requestedModel: string): StructuredResult {
    const record = (response && typeof response === 'object' ? response : {}) as Record<string, unknown>;
    // Provider failures can arrive inside a 200 body.
    const topError = errorBodyMessage(record);
    if (topError) throw new OpenRouterError(`OpenRouter model call failed: ${topError}`);
    const choice = Array.isArray(record.choices) ? record.choices[0] as Record<string, unknown> | undefined : undefined;
    if (!choice) throw new OpenRouterError('OpenRouter returned no choices');
    const choiceError = errorBodyMessage(choice);
    if (choiceError || choice.finish_reason === 'error') {
        throw new OpenRouterError(`OpenRouter model call failed: ${choiceError || 'provider error'}`);
    }
    const message = (choice.message && typeof choice.message === 'object' ? choice.message : {}) as Record<string, unknown>;
    const content = messageText(message.content);
    if (content.trim().length === 0) {
        const refusal = typeof message.refusal === 'string' ? `: ${brief(message.refusal)}` : '';
        const reason = choice.finish_reason === 'length' ? ' (output hit the length limit)' : '';
        throw new OpenRouterError(`OpenRouter model returned no structured output${reason}${refusal}`);
    }
    if (choice.finish_reason === 'length') {
        throw new OpenRouterError('OpenRouter model output was cut off at the length limit');
    }
    const output = parseJsonContent(content);
    if (output === null || typeof output !== 'object') {
        throw new OpenRouterError('OpenRouter model returned no structured output');
    }
    const usage = (record.usage && typeof record.usage === 'object' ? record.usage : {}) as Record<string, unknown>;
    // With a bring-your-own provider key OpenRouter bills only its fee
    // (`cost`); the provider bills the inference itself (`upstream_inference_cost`).
    const details = (usage.cost_details && typeof usage.cost_details === 'object' ? usage.cost_details : {}) as Record<string, unknown>;
    const upstream = usage.is_byok === true && typeof details.upstream_inference_cost === 'number'
        ? details.upstream_inference_cost
        : 0;
    const cost = typeof usage.cost === 'number' ? usage.cost + upstream : undefined;
    const model = typeof record.model === 'string' && record.model.length > 0 ? record.model : requestedModel;
    return { output, models: [model], ...(cost !== undefined && { costUsd: cost }) };
}

function perMillion(value: unknown): number | undefined {
    const parsed = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
    if (!Number.isFinite(parsed) || parsed < 0) return undefined;
    // Per-token prices are tiny decimals; round away float noise.
    return Number((parsed * 1_000_000).toFixed(6));
}

/**
 * Map one `GET /models` entry to an {@link OpenRouterModel}, or `null` when it
 * cannot serve these jobs: no structured output, dynamic routers with unknown
 * price (`-1`), or batch-only/non-text models.
 */
export function toOpenRouterModel(raw: unknown): OpenRouterModel | null {
    if (!raw || typeof raw !== 'object') return null;
    const record = raw as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.length === 0) return null;
    const params = Array.isArray(record.supported_parameters) ? record.supported_parameters : [];
    if (!params.includes('structured_outputs') && !params.includes('response_format')) return null;
    if (Array.isArray(record.endpoints) && !record.endpoints.includes('/api/v1/chat/completions')) return null;
    const architecture = record.architecture && typeof record.architecture === 'object'
        ? record.architecture as Record<string, unknown>
        : {};
    if (Array.isArray(architecture.output_modalities) && !architecture.output_modalities.includes('text')) return null;
    const pricing = record.pricing && typeof record.pricing === 'object' ? record.pricing as Record<string, unknown> : {};
    const inputUsdPerMTok = perMillion(pricing.prompt);
    const outputUsdPerMTok = perMillion(pricing.completion);
    if (inputUsdPerMTok === undefined || outputUsdPerMTok === undefined) return null;
    return {
        id: record.id,
        name: typeof record.name === 'string' && record.name.length > 0 ? record.name : record.id,
        contextLength: typeof record.context_length === 'number' ? record.context_length : 0,
        inputUsdPerMTok,
        outputUsdPerMTok,
    };
}

/** Fetch OpenRouter's public model list (no key needed), keeping structured-output models. */
export async function fetchOpenRouterModels(
    options: { fetch?: FetchLike; baseUrl?: string; timeoutMs?: number; now?: () => number } = {},
): Promise<OpenRouterCatalog> {
    const body = await fetchJson(options.fetch ?? defaultFetch(), `${options.baseUrl ?? OPENROUTER_API_BASE}/models`, {
        timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
    });
    const data = body && typeof body === 'object' ? (body as Record<string, unknown>).data : undefined;
    if (!Array.isArray(data)) throw new OpenRouterError('OpenRouter model list had an unexpected shape');
    const models = data
        .map(toOpenRouterModel)
        .filter((model): model is OpenRouterModel => model !== null)
        .sort((a, b) => a.id.localeCompare(b.id));
    return { models, fetchedAt: (options.now ?? Date.now)() };
}

function optionalNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nullableNumber(value: unknown): number | null | undefined {
    return value === null ? null : optionalNumber(value);
}

/**
 * Validate a key with `GET /key` (no model call, no cost). Throws an
 * {@link OpenRouterError} with `status: 401` for a rejected key.
 */
export async function checkOpenRouterKey(
    apiKey: string,
    options: { fetch?: FetchLike; baseUrl?: string; timeoutMs?: number } = {},
): Promise<OpenRouterKeyInfo> {
    const body = await fetchJson(options.fetch ?? defaultFetch(), `${options.baseUrl ?? OPENROUTER_API_BASE}/key`, {
        apiKey: apiKey.trim(),
        timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
    });
    const data = (body && typeof body === 'object' ? (body as Record<string, unknown>).data : undefined) as Record<string, unknown> | undefined;
    if (!data || typeof data !== 'object') throw new OpenRouterError('OpenRouter key check had an unexpected shape');
    const info: OpenRouterKeyInfo = {};
    if (typeof data.label === 'string') info.label = data.label;
    const usage = optionalNumber(data.usage);
    if (usage !== undefined) info.usageUsd = usage;
    const limit = nullableNumber(data.limit);
    if (limit !== undefined) info.limitUsd = limit;
    const remaining = nullableNumber(data.limit_remaining);
    if (remaining !== undefined) info.limitRemainingUsd = remaining;
    if (typeof data.is_free_tier === 'boolean') info.isFreeTier = data.is_free_tier;
    return info;
}

/** `sk-or-…2e6a`: enough to recognize a key without revealing it. */
export function openRouterKeyHint(apiKey: string): string {
    const key = apiKey.trim();
    const prefix = key.startsWith('sk-or-') ? 'sk-or-' : '';
    return key.length <= prefix.length + 8 ? `${prefix}…` : `${prefix}…${key.slice(-4)}`;
}

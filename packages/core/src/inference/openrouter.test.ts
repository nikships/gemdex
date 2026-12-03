import {
    checkOpenRouterKey,
    fetchOpenRouterModels,
    FetchLike,
    OPENROUTER_DEFAULT_MODEL,
    OpenRouterError,
    openRouterKeyHint,
    OpenRouterRunner,
    parseJsonContent,
    toOpenRouterModel,
    toStrictJsonSchema,
} from './openrouter';

interface Call {
    url: string;
    init: RequestInit;
}

/** Fake fetch answering every call with `status` + `body`, recording requests. */
function fakeFetch(status: number, body: unknown): { fetch: FetchLike; calls: Call[] } {
    const calls: Call[] = [];
    const fetch: FetchLike = async (url, init = {}) => {
        calls.push({ url, init });
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    };
    return { fetch, calls };
}

function completion(content: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        model: 'google/gemini-3.5-flash-lite',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0012 },
        ...extra,
    };
}

const SCHEMA = {
    type: 'object',
    properties: {
        title: { type: 'string' },
        steps: { type: 'array', items: { type: 'object', properties: { cmd: { type: 'string' } }, required: [] } },
    },
    required: ['title'],
};

const request = { systemPrompt: 'sys', prompt: 'user turn', schema: SCHEMA, schemaName: 'digest' };

describe('OpenRouterRunner', () => {
    it('posts a strict json_schema chat completion and parses the answer', async () => {
        const { fetch, calls } = fakeFetch(200, completion('{"title":"T","steps":[]}'));
        const runner = new OpenRouterRunner({ apiKey: ' sk-or-v1-abc ', fetch });
        const result = await runner.runStructured(request);

        expect(result).toEqual({ output: { title: 'T', steps: [] }, models: ['google/gemini-3.5-flash-lite'], costUsd: 0.0012 });
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
        expect(calls[0].init.method).toBe('POST');
        const headers = calls[0].init.headers as Record<string, string>;
        expect(headers.Authorization).toBe('Bearer sk-or-v1-abc');
        expect(headers['X-Title']).toBe('Gemdex');
        expect(headers['HTTP-Referer']).toMatch(/^https:\/\//);
        expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
        const body = JSON.parse(calls[0].init.body as string);
        expect(body.model).toBe(OPENROUTER_DEFAULT_MODEL);
        expect(body.messages).toEqual([
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'user turn' },
        ]);
        expect(body.response_format).toEqual({
            type: 'json_schema',
            json_schema: { name: 'digest', strict: true, schema: toStrictJsonSchema(SCHEMA) },
        });
        expect(body.provider).toEqual({ require_parameters: true });
        expect(body.usage).toEqual({ include: true });
        expect(body.temperature).toBeUndefined();
    });

    it('uses the request model over the runner default', async () => {
        const { fetch, calls } = fakeFetch(200, completion('{"title":"T"}', { model: 'openai/gpt-6-luna' }));
        const result = await new OpenRouterRunner({ apiKey: 'k', model: 'x/default', fetch })
            .runStructured({ ...request, model: 'openai/gpt-6-luna' });
        expect(JSON.parse(calls[0].init.body as string).model).toBe('openai/gpt-6-luna');
        expect(result.models).toEqual(['openai/gpt-6-luna']);
    });

    it('adds the upstream cost for bring-your-own-key routing', async () => {
        const { fetch } = fakeFetch(200, completion('{"title":"T"}', {
            usage: { cost: 0.0001, is_byok: true, cost_details: { upstream_inference_cost: 0.002 } },
        }));
        const result = await new OpenRouterRunner({ apiKey: 'k', fetch }).runStructured(request);
        expect(result.costUsd).toBeCloseTo(0.0021, 10);
    });

    it('accepts fenced JSON and content-part arrays', async () => {
        const fenced = fakeFetch(200, completion('```json\n{"title":"F"}\n```'));
        expect((await new OpenRouterRunner({ apiKey: 'k', fetch: fenced.fetch }).runStructured(request)).output)
            .toEqual({ title: 'F' });
        const parts = fakeFetch(200, completion([{ type: 'text', text: '{"title":' }, { type: 'text', text: '"P"}' }]));
        expect((await new OpenRouterRunner({ apiKey: 'k', fetch: parts.fetch }).runStructured(request)).output)
            .toEqual({ title: 'P' });
    });

    it.each([
        [401, /rejected the API key/],
        [402, /out of credits/],
        [429, /rate limit/],
        [502, /provider failed \(502: Upstream exploded \(Acme\)\)/],
    ])('maps HTTP %i to a readable error', async (status, pattern) => {
        const { fetch } = fakeFetch(status, { error: { code: status, message: 'Upstream exploded', metadata: { provider_name: 'Acme' } } });
        const error = await new OpenRouterRunner({ apiKey: 'k', fetch }).runStructured(request).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(OpenRouterError);
        expect((error as OpenRouterError).status).toBe(status);
        expect((error as Error).message).toMatch(pattern);
    });

    it('rejects provider errors inside a 200 body, empty or cut-off output, and invalid JSON', async () => {
        const cases: Array<[unknown, RegExp]> = [
            [{ error: { message: 'Provider returned error', metadata: { raw: 'schema unsupported' } } }, /Provider returned error: schema unsupported/],
            [{ choices: [{ finish_reason: 'error', error: { message: 'boom' }, message: { content: '' } }] }, /model call failed: boom/],
            [{ choices: [] }, /no choices/],
            [completion(''), /no structured output/],
            [{ choices: [{ finish_reason: 'length', message: { content: '{"title":"T' } }] }, /length limit/],
            [completion('not json'), /invalid JSON: not json/],
            [completion('42'), /no structured output/],
        ];
        for (const [body, pattern] of cases) {
            const { fetch } = fakeFetch(200, body);
            await expect(new OpenRouterRunner({ apiKey: 'k', fetch }).runStructured(request)).rejects.toThrow(pattern);
        }
    });

    it('reports non-JSON bodies and network failures', async () => {
        const html = fakeFetch(200, '<html>gateway</html>');
        await expect(new OpenRouterRunner({ apiKey: 'k', fetch: html.fetch }).runStructured(request))
            .rejects.toThrow(/non-JSON response: <html>gateway<\/html>/);
        const offline: FetchLike = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: new Error('getaddrinfo ENOTFOUND openrouter.ai') }); };
        await expect(new OpenRouterRunner({ apiKey: 'k', fetch: offline }).runStructured(request))
            .rejects.toThrow('Could not reach OpenRouter: getaddrinfo ENOTFOUND openrouter.ai');
    });

    it('times out and honors cancellation', async () => {
        const hang: FetchLike = (_url, init) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
        await expect(new OpenRouterRunner({ apiKey: 'k', fetch: hang, timeoutMs: 20 }).runStructured(request))
            .rejects.toThrow('OpenRouter call timed out');
        const controller = new AbortController();
        const pending = new OpenRouterRunner({ apiKey: 'k', fetch: hang }).runStructured({ ...request, signal: controller.signal });
        controller.abort();
        await expect(pending).rejects.toThrow('OpenRouter call cancelled');
    });

    it('requires a key', () => {
        expect(() => new OpenRouterRunner({ apiKey: '  ' })).toThrow(/needs an API key/);
    });
});

describe('toStrictJsonSchema', () => {
    it('requires every property and forbids extras at every object level', () => {
        expect(toStrictJsonSchema(SCHEMA)).toEqual({
            type: 'object',
            properties: {
                title: { type: 'string' },
                steps: {
                    type: 'array',
                    items: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'], additionalProperties: false },
                },
            },
            required: ['title', 'steps'],
            additionalProperties: false,
        });
        // The input schema is not mutated.
        expect(SCHEMA.required).toEqual(['title']);
    });
});

describe('parseJsonContent', () => {
    it('strips a bare code fence', () => {
        expect(parseJsonContent('```\n{"a":1}\n```')).toEqual({ a: 1 });
    });
});

const RAW_MODELS = {
    data: [
        {
            id: 'google/gemini-3.5-flash-lite',
            name: 'Google: Gemini 3.5 Flash Lite',
            context_length: 1048576,
            pricing: { prompt: '0.0000003', completion: '0.0000025' },
            supported_parameters: ['response_format', 'structured_outputs', 'tools'],
            architecture: { output_modalities: ['text'] },
            endpoints: ['/api/v1/chat/completions', '/api/v1/responses'],
        },
        { id: 'a/no-structured', name: 'A', context_length: 1000, pricing: { prompt: '0.000001', completion: '0.000001' }, supported_parameters: ['tools'] },
        { id: 'openrouter/auto', name: 'Auto', context_length: 1000, pricing: { prompt: '-1', completion: '-1' }, supported_parameters: ['response_format'] },
        { id: 'b/batch:batch', name: 'B', context_length: 1000, pricing: { prompt: '0.000001', completion: '0.000001' }, supported_parameters: ['structured_outputs'], endpoints: ['/api/v1/batches'] },
        { id: 'c/image', name: 'C', context_length: 1000, pricing: { prompt: '0.000001', completion: '0.000001' }, supported_parameters: ['response_format'], architecture: { output_modalities: ['image'] } },
        { id: 'a/free:free', name: 'Free', context_length: 32000, pricing: { prompt: '0', completion: '0' }, supported_parameters: ['response_format'] },
    ],
};

describe('model catalog', () => {
    it('keeps structured-output chat models and converts prices to USD per 1M tokens', async () => {
        const { fetch, calls } = fakeFetch(200, RAW_MODELS);
        const catalog = await fetchOpenRouterModels({ fetch, now: () => 1234 });
        expect(calls[0].url).toBe('https://openrouter.ai/api/v1/models');
        expect((calls[0].init.headers as Record<string, string>).Authorization).toBeUndefined();
        expect(catalog).toEqual({
            fetchedAt: 1234,
            models: [
                { id: 'a/free:free', name: 'Free', contextLength: 32000, inputUsdPerMTok: 0, outputUsdPerMTok: 0 },
                { id: 'google/gemini-3.5-flash-lite', name: 'Google: Gemini 3.5 Flash Lite', contextLength: 1048576, inputUsdPerMTok: 0.3, outputUsdPerMTok: 2.5 },
            ],
        });
    });

    it('rejects an unexpected shape and surfaces HTTP errors', async () => {
        await expect(fetchOpenRouterModels({ fetch: fakeFetch(200, { models: [] }).fetch })).rejects.toThrow(/unexpected shape/);
        await expect(fetchOpenRouterModels({ fetch: fakeFetch(503, 'down').fetch })).rejects.toThrow(/503: down/);
    });

    it('ignores malformed entries', () => {
        expect(toOpenRouterModel(null)).toBeNull();
        expect(toOpenRouterModel({ id: 'x', supported_parameters: ['response_format'], pricing: {} })).toBeNull();
    });
});

describe('checkOpenRouterKey', () => {
    it('maps the key details and sends the bearer key', async () => {
        const { fetch, calls } = fakeFetch(200, {
            data: { label: 'sk-or-v1-979...e6a', usage: 9.8, limit: 50, limit_remaining: 40.2, is_free_tier: false },
        });
        expect(await checkOpenRouterKey('sk-or-v1-key', { fetch })).toEqual({
            label: 'sk-or-v1-979...e6a', usageUsd: 9.8, limitUsd: 50, limitRemainingUsd: 40.2, isFreeTier: false,
        });
        expect(calls[0].url).toBe('https://openrouter.ai/api/v1/key');
        expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer sk-or-v1-key');
    });

    it('keeps unlimited keys as null limits and flags 401', async () => {
        const unlimited = fakeFetch(200, { data: { label: 'x', usage: 0, limit: null, limit_remaining: null } });
        expect(await checkOpenRouterKey('k', { fetch: unlimited.fetch })).toEqual({ label: 'x', usageUsd: 0, limitUsd: null, limitRemainingUsd: null });
        const rejected = await checkOpenRouterKey('bad', { fetch: fakeFetch(401, { error: { code: 401, message: 'No auth credentials found' } }).fetch })
            .catch((e: unknown) => e);
        expect(rejected).toBeInstanceOf(OpenRouterError);
        expect((rejected as OpenRouterError).status).toBe(401);
    });
});

describe('openRouterKeyHint', () => {
    it('shows only the prefix and last four characters', () => {
        expect(openRouterKeyHint('sk-or-v1-0123456789abcdef2e6a')).toBe('sk-or-…2e6a');
        expect(openRouterKeyHint('plainkey0123456789')).toBe('…6789');
        expect(openRouterKeyHint('sk-or-short')).toBe('sk-or-…');
    });
});

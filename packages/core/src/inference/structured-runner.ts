/**
 * Provider-neutral structured-output call used by local digestion and hygiene.
 * Implemented by {@link ClaudeCodeRunner} (local CLI) and
 * {@link OpenRouterRunner} (API key).
 */
export interface StructuredRequest {
    systemPrompt: string;
    /** User turn. */
    prompt: string;
    /** JSON Schema for the answer. The top level must be an object. */
    schema: Record<string, unknown>;
    /** Short identifier for the schema, where the provider asks for one. */
    schemaName?: string;
    model?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
}

export interface StructuredResult {
    output: unknown;
    /** Resolved model ids that served the request. */
    models: string[];
    costUsd?: number;
}

export interface StructuredRunner {
    runStructured(request: StructuredRequest): Promise<StructuredResult>;
}

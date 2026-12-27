// Interface definitions
export interface EmbeddingVector {
    vector: number[];
    dimension: number;
}

export interface InlineEmbeddingData {
    mimeType: string;
    data: string;
}

export type EmbeddingContent = string | {
    inlineData: InlineEmbeddingData;
};

/** Stored text plus the title of the memory it belongs to. */
export interface EmbeddingDocument {
    title: string;
    text: string;
}

const MAX_TITLE_LENGTH = 300;

/** One bounded line, or `none`, the models' documented value for a missing title. */
export function documentTitle(title: string): string {
    return title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH).trimEnd() || 'none';
}

/**
 * Abstract base class for embedding implementations
 */
export abstract class Embedding {
    protected abstract maxTokens: number;

    /**
     * Preprocess text to ensure it's valid for embedding
     * @param text Input text
     * @returns Processed text
     */
    protected preprocessText(text: string): string {
        // Replace empty string with single space
        if (text === '') {
            return ' ';
        }

        // Simple character-based truncation (approximation)
        // Each token is roughly 4 characters on average for English text
        const maxChars = this.maxTokens * 4;
        if (text.length > maxChars) {
            return text.substring(0, maxChars);
        }

        return text;
    }

    /**
     * Detect embedding dimension 
     * @param testText Test text for dimension detection
     * @returns Embedding dimension
     */
    abstract detectDimension(testText?: string): Promise<number>;

    /**
     * Preprocess array of texts
     * @param texts Array of input texts
     * @returns Array of processed texts
     */
    protected preprocessTexts(texts: string[]): string[] {
        return texts.map(text => this.preprocessText(text));
    }

    // Abstract methods that must be implemented by subclasses
    /**
     * Generate text embedding vector
     * @param text Text content
     * @returns Embedding vector
     */
    abstract embed(text: string): Promise<EmbeddingVector>;

    /** Retrieval query embedding; providers may apply a query-only instruction. */
    embedQuery(text: string): Promise<EmbeddingVector> {
        return this.embed(text);
    }

    /**
     * Generate text embedding vectors in batch
     * @param texts Text array
     * @returns Embedding vector array
     */
    abstract embedBatch(texts: string[]): Promise<EmbeddingVector[]>;

    /**
     * Embed stored text together with its title, so a passage that never names
     * its own subject still lands near queries about it. The prompt is the
     * document format EmbeddingGemma 2 and Gemini Embedding 2 are trained on.
     */
    embedDocuments(documents: EmbeddingDocument[]): Promise<EmbeddingVector[]> {
        return this.embedBatch(documents.map(({ title, text }) => `title: ${documentTitle(title)} | text: ${text}`));
    }

    /**
     * Generate embedding vectors for text or inline binary media.
     * Providers that support media should override this method. The default
     * keeps existing text-only embedders working without changing embedBatch.
     */
    async embedContentBatch(contents: EmbeddingContent[]): Promise<EmbeddingVector[]> {
        const texts = contents.map((content) => {
            if (typeof content !== 'string') {
                throw new Error(`${this.getProvider()} embedding does not support inline media content`);
            }
            return content;
        });

        return this.embedBatch(texts);
    }

    /**
     * Embed text or media used as a search query. Providers with a query-only
     * instruction override this; the default embeds it like stored content.
     */
    embedQueryContentBatch(contents: EmbeddingContent[]): Promise<EmbeddingVector[]> {
        return this.embedContentBatch(contents);
    }

    /**
     * Get embedding vector dimension
     * @returns Vector dimension
     */
    abstract getDimension(): number;

    /**
     * Get service provider name
     * @returns Provider name
     */
    abstract getProvider(): string;

    /**
     * Whether this embedding provider/model accepts inline non-text content.
     */
    isMultimodal(): boolean {
        return false;
    }
}

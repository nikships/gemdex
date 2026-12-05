import { StringDecoder } from 'node:string_decoder';
import type { VectorDatabase } from '../vectordb';
import type { BlobStore } from './blob-store';

export interface JsonlExportOutput {
    signal: AbortSignal;
    start(memoryCount: number): void;
    /** Resolves only when the consumer can accept another chunk. */
    write(chunk: string): Promise<void>;
}

const METADATA_BATCH = 32;

async function writeRecord(id: string, raw: unknown, blobs: BlobStore, out: JsonlExportOutput): Promise<void> {
    const meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!meta || typeof meta.title !== 'string' || typeof meta.fullContent !== 'string' ||
        !Number.isFinite(meta.createdAt) || !Number.isFinite(meta.updatedAt) ||
        (meta.attachments !== undefined && !Array.isArray(meta.attachments))) {
        throw new Error(`Invalid stored metadata for memory ${id}`);
    }
    const record = JSON.stringify({ id, title: meta.title, content: meta.fullContent,
        createdAt: meta.createdAt, updatedAt: meta.updatedAt });
    if (!meta.attachments?.length) return out.write(record + '\n');

    await out.write(record.slice(0, -1) + ',"attachments":[');
    for (const [index, att] of meta.attachments.entries()) {
        out.signal.throwIfAborted();
        if (!att || typeof att.id !== 'string' || typeof att.mimeType !== 'string' ||
            typeof att.blobRef !== 'string' || !att.blobRef || !Number.isSafeInteger(att.byteLength) ||
            att.byteLength <= 0 || (att.caption !== undefined && typeof att.caption !== 'string')) {
            throw new Error(`Invalid attachment metadata for memory ${id}, attachment ${index}`);
        }
        const attachment = JSON.stringify({ id: att.id, mimeType: att.mimeType, caption: att.caption });
        await out.write((index ? ',' : '') + attachment.slice(0, -1) + ',"data":"');
        // Even one record can exceed V8's string limit. StringDecoder carries
        // the last 1–2 bytes between reads; only the final group gets padding.
        const base64 = new StringDecoder('base64');
        const chunks = blobs.readChunks?.(att.blobRef, out.signal) ?? [await blobs.get(att.blobRef, out.signal)];
        let length = 0;
        for await (const chunk of chunks) {
            out.signal.throwIfAborted();
            length += chunk.length;
            if (length > att.byteLength) break;
            await out.write(base64.write(chunk));
        }
        if (length !== att.byteLength) {
            throw new Error(`Incomplete attachment ${att.id} on memory ${id}: expected ${att.byteLength} bytes, read ${length}`);
        }
        await out.write(base64.end() + '"}');
    }
    await out.write(']}\n');
}

/** Caller holds the memory write lock: table row addresses and related blob bytes stay together. */
export async function writeJsonlBackup(db: VectorDatabase, banks: string[], blobs: BlobStore, out: JsonlExportOutput): Promise<void> {
    const seen = new Set<string>();
    const inventory = new Map<string, { parent: string; address: bigint }[]>();
    // Current table wins, then configured legacy tables. Inventory only keys:
    // parent metadata (including fullContent) is duplicated in every chunk.
    for (const bank of banks) {
        out.signal.throwIfAborted();
        if (!await db.hasCollection(bank)) continue;
        const keys: { parent: string; address: bigint }[] = [];
        for (const row of await db.query(bank, '', ['relativePath', '_rowid'])) {
            if (typeof row.relativePath !== 'string' || !row.relativePath || typeof row._rowid !== 'bigint') {
                throw new Error(`Invalid memory row key in ${bank}`);
            }
            if (seen.has(row.relativePath)) continue;
            seen.add(row.relativePath);
            keys.push({ parent: row.relativePath, address: row._rowid });
        }
        inventory.set(bank, keys);
    }

    out.signal.throwIfAborted();
    out.start(seen.size);
    for (const [bank, keys] of inventory) {
        for (let i = 0; i < keys.length; i += METADATA_BATCH) {
            out.signal.throwIfAborted();
            const batch = keys.slice(i, i + METADATA_BATCH);
            const pending = new Set(batch.map(key => key.parent));
            // Lance takes physical rows directly (_rowid is indexed); no table
            // scan per parent, and portable string IDs never enter the filter.
            const rows = await db.query(bank, `_rowid IN (${batch.map(key => key.address).join(',')})`, ['relativePath', 'metadata']);
            for (const { relativePath, metadata } of rows) {
                out.signal.throwIfAborted();
                if (!pending.delete(relativePath)) throw new Error(`Unexpected memory row during export from ${bank}`);
                await writeRecord(relativePath, metadata, blobs, out);
            }
            if (pending.size) throw new Error(`Missing memory rows during export from ${bank}`);
        }
    }
}

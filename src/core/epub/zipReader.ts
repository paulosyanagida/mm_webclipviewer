/**
 * Zero-dependency ZIP archive reader (REQ-DOC-03d / REQ-INGEST-03).
 *
 * Uses the web-standard `DecompressionStream('deflate-raw')` — available in Node 22+,
 * Chromium, and WebKit — so no compression library inflates the Single-HTML budget
 * (REQ-DUAL-02). Everything is fail-closed: corrupt archives, path traversal, and
 * zip-bomb metadata are returned as error results, never thrown, so callers can fall
 * back to extracted text safely.
 */

/** Central-directory metadata caps — ZIP bomb protection. */
const MAX_ENTRIES = 2048;
const MAX_TOTAL_UNCOMPRESSED = 96 * 1024 * 1024; // 96 MiB declared total
const MAX_ENTRY_UNCOMPRESSED = 24 * 1024 * 1024; // 24 MiB per entry

export interface ZipArchiveEntry {
  readonly name: string;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly method: number;
  readonly localHeaderOffset: number;
}

export interface ZipArchive {
  readonly entryNames: readonly string[];
  /** Reads and inflates one entry; null when absent or when inflation fails. */
  readonly readFile: (name: string) => Promise<Uint8Array | null>;
  /** Reads one entry as UTF-8 text; null when absent or undecodable. */
  readonly readTextFile: (name: string) => Promise<string | null>;
}

export type ZipOpenResult =
  | { readonly ok: true; readonly archive: ZipArchive }
  | { readonly ok: false; readonly error: string };

function fail(error: string): ZipOpenResult {
  return { ok: false, error };
}

/** ZIP paths must be plain relative forward-slash paths — anything else is hostile. */
function isSafeEntryName(name: string): boolean {
  if (name.length === 0 || name.startsWith('/')) return false;
  if (name.includes('\\')) return false;
  if (name.includes('\0')) return false;
  return !name.split('/').some((segment) => segment === '..');
}

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

/** Blob.stream() is missing in jsdom — push the bytes through a manual ReadableStream. */
function singleChunkStream(data: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
}

/**
 * Reads a stream chunk-by-chunk with a hard real-time cap: the moment accumulated
 * output would exceed `maxBytes` the reader is cancelled and null is returned —
 * the buffered-forever `new Response(stream).arrayBuffer()` pattern would let a
 * dishonest archive (tiny declared size, huge real inflation) exhaust memory
 * before the post-inflation length check ever ran. A stream that completes
 * naturally at or under the cap returns its bytes; cancellation always yields
 * null because truncated output can never be trusted as the real entry.
 */
export async function readStreamWithCap(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

async function inflateRaw(data: Uint8Array, maxBytes: number): Promise<Uint8Array | null> {
  const ds = new DecompressionStream('deflate-raw') as unknown as ReadableWritablePair<
    Uint8Array,
    Uint8Array
  >;
  const stream = singleChunkStream(data).pipeThrough(ds);
  return readStreamWithCap(stream, maxBytes);
}

/**
 * Parses the central directory of a ZIP archive. Validation happens entirely on
 * metadata before a single byte is inflated: entry count, declared uncompressed
 * sizes (total and per-entry), and path safety all gate the archive up-front.
 */
export async function openZipArchive(bytes: Uint8Array): Promise<ZipOpenResult> {
  try {
    if (bytes.length < 22) return fail('archive too small to be a ZIP');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // Locate the End Of Central Directory record — scan backwards for its signature.
    let eocdOffset = -1;
    const scanFloor = Math.max(0, bytes.length - 22 - 65536);
    for (let i = bytes.length - 22; i >= scanFloor; i -= 1) {
      if (readU32(view, i) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) return fail('end of central directory not found');

    const entryCount = readU16(view, eocdOffset + 10);
    if (entryCount > MAX_ENTRIES) return fail(`entry count ${entryCount} exceeds cap`);
    const centralOffset = readU32(view, eocdOffset + 16);
    if (centralOffset >= bytes.length) return fail('central directory out of bounds');

    const entries = new Map<string, ZipArchiveEntry>();
    let totalUncompressed = 0;
    let cursor = centralOffset;
    for (let i = 0; i < entryCount; i += 1) {
      if (cursor + 46 > bytes.length) return fail('central directory truncated');
      if (readU32(view, cursor) !== 0x02014b50) return fail('central directory corrupt');
      const method = readU16(view, cursor + 10);
      const compressedSize = readU32(view, cursor + 20);
      const uncompressedSize = readU32(view, cursor + 24);
      const nameLength = readU16(view, cursor + 28);
      const extraLength = readU16(view, cursor + 30);
      const commentLength = readU16(view, cursor + 32);
      const localHeaderOffset = readU32(view, cursor + 42);
      if (cursor + 46 + nameLength > bytes.length) return fail('entry name truncated');
      const name = new TextDecoder().decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
      if (!isSafeEntryName(name)) return fail(`unsafe entry path: ${name}`);
      if (method !== 0 && method !== 8) return fail(`unsupported method ${method}`);
      if (uncompressedSize > MAX_ENTRY_UNCOMPRESSED) {
        return fail(`entry ${name} exceeds per-entry size cap`);
      }
      totalUncompressed += uncompressedSize;
      if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED) {
        return fail('declared uncompressed total exceeds zip bomb cap');
      }
      // First occurrence wins — duplicate names are ambiguous and hostile input
      // sometimes repeats them; the EPUB spec never requires duplicates.
      if (!entries.has(name)) {
        entries.set(name, {
          name,
          compressedSize,
          uncompressedSize,
          method,
          localHeaderOffset,
        });
      }
      cursor += 46 + nameLength + extraLength + commentLength;
    }

    const readFile = async (name: string): Promise<Uint8Array | null> => {
      const entry = entries.get(name);
      if (!entry) return null;
      try {
        const local = entry.localHeaderOffset;
        if (local + 30 > bytes.length) return null;
        if (readU32(view, local) !== 0x04034b50) return null;
        const localNameLength = readU16(view, local + 26);
        const localExtraLength = readU16(view, local + 28);
        const dataStart = local + 30 + localNameLength + localExtraLength;
        if (dataStart + entry.compressedSize > bytes.length) return null;
        const raw = bytes.slice(dataStart, dataStart + entry.compressedSize);
        const maxBytes = Math.min(entry.uncompressedSize, MAX_ENTRY_UNCOMPRESSED);
        const data = entry.method === 8 ? await inflateRaw(raw, maxBytes) : raw;
        if (!data) return null;
        if (data.length !== entry.uncompressedSize) return null;
        return data;
      } catch {
        return null;
      }
    };

    return {
      ok: true,
      archive: {
        entryNames: Array.from(entries.keys()),
        readFile,
        readTextFile: async (name) => {
          const data = await readFile(name);
          if (!data) return null;
          try {
            return new TextDecoder('utf-8', { fatal: true }).decode(data);
          } catch {
            return null;
          }
        },
      },
    };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

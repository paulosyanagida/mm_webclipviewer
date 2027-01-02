/**
 * REQ-DOC-03d / REQ-INGEST-03 — zero-dependency ZIP reader fail-closed contract.
 * Red phase: src/core/epub/zipReader.ts does not exist yet — every test must fail.
 */
import { describe, expect, it } from 'vitest';
import { openZipArchive } from '../src/core/epub/zipReader';
import { buildZip } from './helpers/epubFixture';

const enc = (text: string) => new TextEncoder().encode(text);

describe('zipReader — Store/Deflate extraction', () => {
  it('reads stored and deflated entries byte-exactly', async () => {
    const alpha = enc('alpha store content — 格納テキスト');
    const beta = enc('beta deflate content — deflate 圧縮テキスト'.repeat(40));
    const zip = await buildZip([
      { name: 'alpha.txt', data: alpha, compress: 'store' },
      { name: 'dir/beta.txt', data: beta, compress: 'deflate' },
    ]);
    const result = await openZipArchive(zip);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect([...result.archive.entryNames].sort()).toEqual(['alpha.txt', 'dir/beta.txt']);
    const readAlpha = await result.archive.readFile('alpha.txt');
    const readBeta = await result.archive.readFile('dir/beta.txt');
    expect(readAlpha && Array.from(readAlpha)).toEqual(Array.from(alpha));
    expect(readBeta && Array.from(readBeta)).toEqual(Array.from(beta));
  });

  it('returns null for missing entries without throwing', async () => {
    const zip = await buildZip([{ name: 'a.txt', data: enc('x') }]);
    const result = await openZipArchive(zip);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(await result.archive.readFile('missing.txt')).toBeNull();
  });
});

describe('zipReader — fail-closed rejection (REQ-INGEST-03)', () => {
  it('rejects entries with .. traversal, leading slash, and backslashes', async () => {
    const zip = await buildZip([
      { name: 'ok.txt', data: enc('ok') },
      { name: '../evil.txt', data: enc('evil') },
    ]);
    const result = await openZipArchive(zip);
    expect(result.ok).toBe(false);

    const zip2 = await buildZip([{ name: '/abs.txt', data: enc('x') }]);
    expect((await openZipArchive(zip2)).ok).toBe(false);

    const zip3 = await buildZip([{ name: 'dir\\evil.txt', data: enc('x') }]);
    expect((await openZipArchive(zip3)).ok).toBe(false);
  });

  it('rejects corrupt archives as an error result without throwing', async () => {
    const garbage = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    const result = await openZipArchive(garbage);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.length).toBeGreaterThan(0);
  });

  it('rejects archives whose declared uncompressed total exceeds the bomb cap', async () => {
    // Many small entries whose declared uncompressed sizes sum past the cap — the
    // reader must reject from central-directory metadata alone, without inflating.
    const entries = Array.from({ length: 200 }, (_, i) => ({
      name: `f${i}.txt`,
      data: new Uint8Array(1024 * 1024).fill(0x61), // 1 MiB each → 200 MiB declared
      compress: 'deflate' as const,
    }));
    const zip = await buildZip(entries);
    const result = await openZipArchive(zip);
    expect(result.ok).toBe(false);
  });

  it('rejects archives exceeding the entry-count cap', async () => {
    const entries = Array.from({ length: 2100 }, (_, i) => ({
      name: `f${i}.txt`,
      data: enc('x'),
    }));
    const zip = await buildZip(entries);
    expect((await openZipArchive(zip)).ok).toBe(false);
  });
});

describe('zipReader — real-time streaming inflation cap (P2 5117659049)', () => {
  it('readStreamWithCap cancels an infinite stream instead of buffering forever', async () => {
    const { readStreamWithCap } = await import('../src/core/epub/zipReader');
    // An endless zero-chunk producer — any implementation buffering the full
    // stream (Response.arrayBuffer-style) hangs here forever and the test times out.
    const infinite = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024).fill(0x61));
      },
    });
    const result = await readStreamWithCap(infinite, 16);
    expect(result).toBeNull();
  });

  it('readStreamWithCap returns bytes when the stream completes within the cap', async () => {
    const { readStreamWithCap } = await import('../src/core/epub/zipReader');
    const payload = enc('exactly sixteen!'); // 16 bytes
    expect(payload.length).toBe(16);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    const result = await readStreamWithCap(stream, 16);
    expect(result).not.toBeNull();
    expect(Array.from(result ?? [])).toEqual(Array.from(payload));
  });

  it('dishonest zip — tiny declared size, huge real inflation — is cut mid-stream to null', async () => {
    // Central directory lies: uncompressedSize says 16, but the deflate stream
    // inflates to 8 MiB. The reader must cancel the stream in real time and fail
    // closed — never buffering the bomb.
    const big = new Uint8Array(8 * 1024 * 1024).fill(0x61);
    const honest = await buildZip([{ name: 'bomb.txt', data: big, compress: 'deflate' as const }]);
    // Tamper the central-directory uncompressedSize field down to 16. The field
    // sits at +24 inside the central record (sig 0x02014b50); find the record and patch.
    const tampered = new Uint8Array(honest);
    const view = new DataView(tampered.buffer);
    let cd = -1;
    for (let i = 0; i + 4 < tampered.length; i += 1) {
      if (view.getUint32(i, true) === 0x02014b50) {
        cd = i;
        break;
      }
    }
    expect(cd).toBeGreaterThan(0);
    view.setUint32(cd + 24, 16, true);
    const result = await openZipArchive(tampered);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const data = await result.archive.readFile('bomb.txt');
    expect(data).toBeNull();
  });
});

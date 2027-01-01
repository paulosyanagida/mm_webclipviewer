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

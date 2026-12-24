import { describe, expect, it } from 'vitest';
import { extractHostFromUrl, normalizeCanonicalUrl } from '../src/core/ingest/ingestLogic';
import fixture from '../tests/fixtures/url-normalization-vectors.json';

// The TypeScript and Rust normalizers must produce byte-identical output for every shared
// vector (ADR-07, Slice 1F-2): the memory adapter dedups in TypeScript while the Desktop
// core dedups in Rust, so any divergence either misses duplicates or false-positives
// depending on the runtime.
describe('URL normalization TS/shared-fixture parity (ADR-07)', () => {
  for (const vector of fixture.canonical) {
    it(`normalizeCanonicalUrl(${JSON.stringify(vector.input)})`, () => {
      expect(normalizeCanonicalUrl(vector.input)).toBe(vector.output);
    });
  }
  for (const vector of fixture.host) {
    it(`extractHostFromUrl(${JSON.stringify(vector.input)})`, () => {
      expect(extractHostFromUrl(vector.input)).toBe(vector.output);
    });
  }
});

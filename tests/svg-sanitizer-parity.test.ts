import { describe, expect, it } from 'vitest';
import { sanitizeSvgContent } from '../src/core/ingest/ingestLogic';
import fixture from '../tests/fixtures/svg-sanitizer-parity.json';

// The TypeScript and Rust SVG sanitizers must produce byte-identical output for every
// shared vector (REQ-INGEST-04, Slice 1B): the frontend pre-sanitizes for display while
// the Rust side re-verifies before persist, so any divergence either leaks active content
// into originals or rejects valid saves.
describe('SVG sanitizer TS/Rust parity fixture', () => {
  for (const vector of fixture.vectors) {
    it(`sanitizeSvgContent matches the shared oracle: ${vector.name}`, () => {
      expect(sanitizeSvgContent(vector.input)).toBe(vector.expected);
    });
  }
});

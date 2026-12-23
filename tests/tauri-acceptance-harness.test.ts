import { describe, expect, it } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import {
  createTauriAcceptanceFixtures,
  extractAcceptanceReportFromNote,
  runTauriAcceptancePhase,
  runTauriMainAppAcceptancePhase,
  serializeAcceptanceReportForNote,
} from '../src/adapters/tauri/acceptanceHarness';

describe('macOS Tauri acceptance harness (REQ-DATA-01/03, REQ-INGEST-01/05)', () => {
  it('creates deterministic PDF/PNG fixtures with binary tokens', () => {
    const fixtures = createTauriAcceptanceFixtures();

    expect(fixtures.pdf.bytes.byteLength).toBeGreaterThan(100);
    expect(new TextDecoder().decode(fixtures.pdf.bytes)).toContain('REAL_DEVICE_PDF_BINARY_TOKEN');
    expect(fixtures.png.bytes.byteLength).toBeGreaterThan(50);
    expect(fixtures.pdf.input.fileName).toBe('real-device.pdf');
    expect(fixtures.png.input.fileName).toBe('real-device.png');
  });

  it('exposes the top-level main-app UI verification phase contract', () => {
    expect(typeof runTauriMainAppAcceptancePhase).toBe('function');
  });

  it('redacts fixture search tokens before storing the report inside the indexed workspace', () => {
    const fixtures = createTauriAcceptanceFixtures();
    const serialized = serializeAcceptanceReportForNote({
      schema: 1,
      phase: 'verify',
      ok: false,
      startedAt: '2026-12-17T00:00:00Z',
      finishedAt: '2026-12-17T00:00:01Z',
      checks: [
        {
          name: 'search diagnostic',
          ok: false,
          detail: `${fixtures.pdf.bodyToken} ${fixtures.png.bodyToken} ${fixtures.noteToken} ${fixtures.quoteToken}`,
        },
      ],
    });
    for (const token of [
      fixtures.pdf.bodyToken,
      fixtures.png.bodyToken,
      fixtures.noteToken,
      fixtures.quoteToken,
    ]) {
      expect(serialized).not.toContain(token);
    }
    expect(serialized).toContain('[acceptance-token]');
  });

  it('runs seed and post-restart verification phases through BackendPort and stores a JSON report note', async () => {
    const backend = new MemoryBackend();

    const seed = await runTauriAcceptancePhase(backend, 'seed');
    expect(seed.ok).toBe(true);
    expect(seed.pdfItemId).toBeTruthy();
    expect(seed.pngItemId).toBeTruthy();

    const verify = await runTauriAcceptancePhase(backend, 'verify');
    expect(verify.ok).toBe(true);
    expect(verify.pdfItemId).toBe(seed.pdfItemId);
    expect(verify.pngItemId).toBe(seed.pngItemId);
    expect(verify.checks.map((c) => c.name)).toContain(
      'external editor command returned note path',
    );
    expect(verify.checks.map((c) => c.name)).toContain('Finder reveal command returned clip path');

    const reportNote = await backend.getNote(seed.pngItemId ?? '');
    const parsed = extractAcceptanceReportFromNote(reportNote);
    expect(parsed?.phase).toBe('verify');
    expect(parsed?.ok).toBe(true);
  });
});

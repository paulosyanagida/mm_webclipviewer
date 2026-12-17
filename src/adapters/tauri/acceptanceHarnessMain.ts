import { runTauriAcceptancePhase, type TauriAcceptanceReport } from './acceptanceHarness';
import { TauriBackend } from './tauriBackend';

function renderReport(report: TauriAcceptanceReport): void {
  const root = document.getElementById('acceptance-root');
  if (!root) return;
  document.title = report.ok
    ? `Webclip acceptance ${report.phase}: OK`
    : `Webclip acceptance ${report.phase}: FAIL`;
  root.innerHTML = '';
  const heading = document.createElement('h1');
  heading.textContent = document.title;
  const pre = document.createElement('pre');
  pre.id = 'acceptance-report';
  pre.textContent = JSON.stringify(report, null, 2);
  root.append(heading, pre);
}

async function main(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const phaseParam = params.get('phase');
  const phase = phaseParam === 'verify' || phaseParam === 'ui' ? phaseParam : 'seed';
  if (!('__TAURI_INTERNALS__' in window)) {
    renderReport({
      schema: 1,
      phase,
      ok: false,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      checks: [{ name: 'running inside a real Tauri WebView', ok: false }],
      error: 'window.__TAURI_INTERNALS__ is unavailable',
    });
    return;
  }
  if (phase === 'ui') {
    renderReport({
      schema: 1,
      phase,
      ok: false,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      checks: [{ name: 'top-level main-app UI acceptance route', ok: false }],
      error: 'use http://localhost:1420/?webclipAcceptance=ui for main-app UI acceptance',
    });
    return;
  }
  const backend = new TauriBackend();
  const report = await runTauriAcceptancePhase(backend, phase);
  renderReport(report);
}

void main();

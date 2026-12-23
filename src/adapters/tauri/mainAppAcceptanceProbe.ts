import { runTauriMainAppAcceptancePhase } from './acceptanceHarness';
import { TauriBackend } from './tauriBackend';

/**
 * Dev-only macOS real-WKWebView acceptance probe. This module is dynamically
 * imported from the Vite entrypoint only when `?webclipAcceptance=ui` is present.
 */
export async function runMainAppAcceptanceProbe(): Promise<void> {
  if (!('__TAURI_INTERNALS__' in window)) return;
  const report = await runTauriMainAppAcceptancePhase(new TauriBackend());
  document.title = report.ok
    ? 'Webclip main-app acceptance: OK'
    : 'Webclip main-app acceptance: FAIL';
}

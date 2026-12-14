import type { BackendPort } from '../core/ports/backend';
import { MemoryBackend } from './memory/memoryBackend';

/**
 * Build-time tree-shaken backend factory (REQ-DUAL-01, REQ-DUAL-02).
 * When built with `--mode singlehtml`, `__APP_RUNTIME_MODE__ === 'singlehtml'` is
 * constant-folded so the dynamic import of `tauriBackend` is eliminated completely
 * from the Single-HTML artifact.
 */
export async function createBackend(): Promise<BackendPort> {
  if (__APP_RUNTIME_MODE__ === 'singlehtml') {
    const snapshot = typeof window !== 'undefined' ? window.__WEBCLIP_SNAPSHOT__ : undefined;
    return new MemoryBackend(snapshot);
  }

  const isTauriRuntime =
    typeof window !== 'undefined' && '__TAURI_INTERNALS__' in (window as object);
  if (isTauriRuntime) {
    const mod = await import('./tauri/tauriBackend');
    return new mod.TauriBackend();
  }

  const snapshot = typeof window !== 'undefined' ? window.__WEBCLIP_SNAPSHOT__ : undefined;
  return new MemoryBackend(snapshot);
}

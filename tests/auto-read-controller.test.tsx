/**
 * ADR-06 — automatic read marking controller contract:
 * - default OFF: neither dwell nor direct requests fire
 * - ON: dwell marks read; article switch cancels the old timer
 * - manual unread suppresses same-session re-marking; revisiting through another
 *   article re-arms
 * - idempotent: repeated/racing requests never flip back to unread
 * - never fires for trash items, narrow list-only view, open modal, hidden tab
 */
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryBackend } from '../src/adapters/memory/memoryBackend';
import { useViewerController } from '../src/state/useViewerController';

const UNREAD_A = 'wc-20261031-0142';
const UNREAD_B = 'wc-20261030-0911';

function boot() {
  window.localStorage.clear();
  const backend = new MemoryBackend();
  const hook = renderHook(() => useViewerController(backend));
  return { backend, ...hook };
}

async function unreadOf(backend: MemoryBackend, id: string): Promise<boolean | null> {
  const item = await backend.getItem(id);
  return item ? item.unread : null;
}

describe('ADR-06 automatic read marking — controller integration', () => {
  afterEach(() => {
    window.localStorage.clear();
  });

  it('default OFF: the dwell timer never fires even after long waits', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    expect(await unreadOf(backend, UNREAD_A)).toBe(true);
    // Well beyond any plausible delay — nothing may happen with the master switch off.
    await new Promise((r) => setTimeout(r, 1400));
    expect(await unreadOf(backend, UNREAD_A)).toBe(true);
    // Direct requests are gated by the master switch too.
    act(() => result.current.actions.requestAutoMarkRead(UNREAD_A));
    await new Promise((r) => setTimeout(r, 60));
    expect(await unreadOf(backend, UNREAD_A)).toBe(true);
  }, 8000);

  it('ON: the dwell timer marks the viewed article read after the configured delay', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    await waitFor(() => expect(unreadOf(backend, UNREAD_A)).resolves.toBe(false), {
      timeout: 3000,
    });
  }, 8000);

  it('article switch cancels the old timer — the abandoned article stays unread', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    // Switch away well before the 1s dwell elapses.
    await new Promise((r) => setTimeout(r, 300));
    act(() => result.current.actions.selectItem(UNREAD_B));
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_B));
    // Wait long enough that the FIRST timer would have fired had it survived.
    await new Promise((r) => setTimeout(r, 1200));
    expect(await unreadOf(backend, UNREAD_A)).toBe(true);
    // …while the newly viewed article does get marked by its own timer.
    await waitFor(() => expect(unreadOf(backend, UNREAD_B)).resolves.toBe(false), {
      timeout: 3000,
    });
  }, 9000);

  it('manual unread suppresses same-session re-marking; revisiting re-arms', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    await waitFor(() => expect(unreadOf(backend, UNREAD_A)).resolves.toBe(false), {
      timeout: 3000,
    });

    // Manually flip the viewed item back to unread — suppression engages.
    await act(async () => {
      await result.current.actions.toggleRead(UNREAD_A);
    });
    expect(await unreadOf(backend, UNREAD_A)).toBe(true);
    // Far beyond the dwell delay — automatic marking must stay silent.
    await new Promise((r) => setTimeout(r, 1400));
    expect(await unreadOf(backend, UNREAD_A)).toBe(true);
    // Even a direct sensor request is suppressed.
    act(() => result.current.actions.requestAutoMarkRead(UNREAD_A));
    await new Promise((r) => setTimeout(r, 60));
    expect(await unreadOf(backend, UNREAD_A)).toBe(true);

    // Navigate away through another article and back — the session re-arms.
    act(() => result.current.actions.selectItem(UNREAD_B));
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_B));
    act(() => result.current.actions.selectItem(UNREAD_A));
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await waitFor(() => expect(unreadOf(backend, UNREAD_A)).resolves.toBe(false), {
      timeout: 3000,
    });
  }, 14000);

  it('idempotent: racing requests never flip the item back to unread', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    // Fire several requests in parallel — all must converge to exactly one transition.
    act(() => {
      result.current.actions.requestAutoMarkRead(UNREAD_A);
      result.current.actions.requestAutoMarkRead(UNREAD_A);
      result.current.actions.requestAutoMarkRead(UNREAD_A);
    });
    await waitFor(() => expect(unreadOf(backend, UNREAD_A)).resolves.toBe(false), {
      timeout: 3000,
    });
    // Further requests after the transition are complete no-ops — still read.
    act(() => result.current.actions.requestAutoMarkRead(UNREAD_A));
    await new Promise((r) => setTimeout(r, 100));
    expect(await unreadOf(backend, UNREAD_A)).toBe(false);
  }, 8000);

  it('never fires for trash items', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    await act(async () => {
      await backend.trashItems([UNREAD_B]);
    });
    act(() => result.current.actions.requestAutoMarkRead(UNREAD_B));
    await new Promise((r) => setTimeout(r, 200));
    expect(await unreadOf(backend, UNREAD_B)).toBe(true);
  }, 8000);

  it('never fires while a modal dialog layer is open', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    try {
      act(() => result.current.actions.requestAutoMarkRead(UNREAD_A));
      await new Promise((r) => setTimeout(r, 200));
      expect(await unreadOf(backend, UNREAD_A)).toBe(true);
    } finally {
      modal.remove();
    }
    // Once the modal closes the very same request goes through.
    act(() => result.current.actions.requestAutoMarkRead(UNREAD_A));
    await waitFor(() => expect(unreadOf(backend, UNREAD_A)).resolves.toBe(false), {
      timeout: 2000,
    });
  }, 8000);

  it('never fires in the narrow list-only view (article not open)', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    // mobilePane starts as 'list' — selection happened without opening the doc.
    try {
      act(() => result.current.actions.requestAutoMarkRead(UNREAD_A));
      await new Promise((r) => setTimeout(r, 200));
      expect(await unreadOf(backend, UNREAD_A)).toBe(true);
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true });
    }
  }, 8000);

  it('never fires while the document is hidden (background tab)', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      act(() => result.current.actions.requestAutoMarkRead(UNREAD_A));
      await new Promise((r) => setTimeout(r, 200));
      expect(await unreadOf(backend, UNREAD_A)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  }, 8000);
});

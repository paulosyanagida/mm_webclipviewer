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

  it('unread nav browsing: automatic marking behaves identically to manual marking (no blanking)', async () => {
    // ADR-06 safety contract: firing inside the unread-only nav must follow the
    // EXACT same selection-retention path as a manual mark — and the reading
    // surface must never blank out. Proven by direct comparison of both paths.

    // Path A — automatic fire in the unread nav.
    const auto = boot();
    await waitFor(() => expect(auto.result.current.state.selectedId).toBe(UNREAD_A));
    act(() => auto.result.current.actions.setNav('unread'));
    await act(async () => {
      await auto.result.current.actions.updateSettings({
        autoMarkRead: true,
        autoMarkReadDelaySec: 1,
      });
    });
    await waitFor(() => expect(unreadOf(auto.backend, UNREAD_A)).resolves.toBe(false), {
      timeout: 3000,
    });
    await waitFor(() => expect(auto.result.current.state.selectionBusy).toBe(false));
    const autoOutcome = {
      selectedId: auto.result.current.state.selectedId,
      selectedItemId: auto.result.current.state.selectedItem?.id ?? null,
    };
    auto.unmount();

    // Path B — manual toggle in the identical scenario.
    const manual = boot();
    await waitFor(() => expect(manual.result.current.state.selectedId).toBe(UNREAD_A));
    act(() => manual.result.current.actions.setNav('unread'));
    await act(async () => {
      await manual.result.current.actions.toggleRead(UNREAD_A);
    });
    await waitFor(() => expect(manual.result.current.state.selectionBusy).toBe(false));
    const manualOutcome = {
      selectedId: manual.result.current.state.selectedId,
      selectedItemId: manual.result.current.state.selectedItem?.id ?? null,
    };
    manual.unmount();

    // Identical outcomes — and neither path leaves a blank reader.
    expect(autoOutcome).toEqual(manualOutcome);
    expect(
      autoOutcome.selectedItemId,
      'reading surface never blanks after auto-marking',
    ).not.toBeNull();
  }, 14000);

  it('never fires for trash items', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    // Select the target first so the selection guard passes — the TRASH state alone
    // must be what stops the automatic transition.
    act(() => result.current.actions.selectItem(UNREAD_B));
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_B));
    await act(async () => {
      await backend.trashItems([UNREAD_B]);
    });
    act(() => result.current.actions.requestAutoMarkRead(UNREAD_B));
    await new Promise((r) => setTimeout(r, 200));
    expect(await unreadOf(backend, UNREAD_B)).toBe(true);
  }, 8000);

  it('settings dialog open blocks the dwell; closing re-arms a fresh timer', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    // Controller-state modal — the SettingsDialog is a NATIVE <dialog> element with
    // no role/aria-modal attributes, so DOM-only detection can never see it.
    act(() => result.current.actions.setSettingsOpen(true));
    const dlg = document.createElement('dialog');
    dlg.setAttribute('open', '');
    document.body.appendChild(dlg);
    try {
      await new Promise((r) => setTimeout(r, 1400));
      expect(await unreadOf(backend, UNREAD_A)).toBe(true);
    } finally {
      dlg.remove();
    }
    // Closing the dialog re-arms the dwell — the article is marked after a fresh delay.
    act(() => result.current.actions.setSettingsOpen(false));
    await waitFor(() => expect(unreadOf(backend, UNREAD_A)).resolves.toBe(false), {
      timeout: 3000,
    });
  }, 10000);

  it('narrow list-only blocks; the list→doc transition re-arms the dwell', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    try {
      act(() => {
        result.current.actions.setMobilePane('list');
        window.dispatchEvent(new Event('resize'));
      });
      await new Promise((r) => setTimeout(r, 1400));
      expect(await unreadOf(backend, UNREAD_A)).toBe(true);
      // Opening the article — same selection — must arm a fresh dwell timer.
      act(() => result.current.actions.setMobilePane('doc'));
      await waitFor(() => expect(unreadOf(backend, UNREAD_A)).resolves.toBe(false), {
        timeout: 3000,
      });
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true });
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
    }
  }, 10000);

  it('hidden tab blocks; visible + visibilitychange re-arms the dwell', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await new Promise((r) => setTimeout(r, 1400));
      expect(await unreadOf(backend, UNREAD_A)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(unreadOf(backend, UNREAD_A)).resolves.toBe(false), {
      timeout: 3000,
    });
  }, 10000);

  it('a DOM-only modal blocking the fire re-checks and fires after it closes', async () => {
    const { result, backend } = boot();
    await waitFor(() => expect(result.current.state.selectedId).toBe(UNREAD_A));
    await act(async () => {
      await result.current.actions.updateSettings({ autoMarkRead: true, autoMarkReadDelaySec: 1 });
    });
    // ActionSheet / full-mode BottomSheet carry role+aria-modal but are invisible to
    // controller state — open one just before the 1s dwell elapses.
    await new Promise((r) => setTimeout(r, 800));
    const modal = document.createElement('div');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    document.body.appendChild(modal);
    // The dwell fire time passes while the modal is open — nothing may happen.
    await new Promise((r) => setTimeout(r, 800));
    expect(await unreadOf(backend, UNREAD_A)).toBe(true);
    // After the modal closes the blocked fire must still land — without any new trigger.
    modal.remove();
    await waitFor(() => expect(unreadOf(backend, UNREAD_A)).resolves.toBe(false), {
      timeout: 3000,
    });
  }, 10000);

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

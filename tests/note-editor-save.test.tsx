import { EditorView } from '@codemirror/view';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NoteEditor } from '../src/ui/NoteEditor';

describe('NoteEditor persistence failure recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a failed draft uncommitted so leaving the editor retries the same note save (REQ-NFR-02, REQ-INGEST-05)', async () => {
    vi.useFakeTimers();
    const onSave = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);

    const { unmount } = render(<NoteEditor itemId="wc-note-retry" value="" onSave={onSave} />);
    const host = screen.getByTestId('note-editor-cm6');
    const view = EditorView.findFromDOM(host);
    expect(view).not.toBeNull();

    act(() => {
      view?.dispatch({ changes: { from: 0, to: 0, insert: '永続化に失敗しても残したい下書き' } });
    });
    act(() => {
      vi.advanceTimersByTime(220);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenLastCalledWith('wc-note-retry', '永続化に失敗しても残したい下書き', {
      recordUndo: false,
    });

    unmount();

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith('wc-note-retry', '永続化に失敗しても残したい下書き', {
      recordUndo: true,
      previousNote: '',
    });
  });

  it('does not treat a failed blur save as committed, allowing a later blur to retry (REQ-NFR-02)', async () => {
    vi.useFakeTimers();
    const onSave = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);

    render(<NoteEditor itemId="wc-note-retry" value="" onSave={onSave} />);
    const host = screen.getByTestId('note-editor-cm6');
    const view = EditorView.findFromDOM(host);
    expect(view).not.toBeNull();

    act(() => {
      view?.dispatch({ changes: { from: 0, to: 0, insert: 'blur 保存に失敗する下書き' } });
    });
    act(() => {
      view?.contentDOM.dispatchEvent(new FocusEvent('blur'));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenLastCalledWith('wc-note-retry', 'blur 保存に失敗する下書き', {
      recordUndo: true,
      previousNote: '',
    });

    act(() => {
      view?.contentDOM.dispatchEvent(new FocusEvent('focus'));
      view?.contentDOM.dispatchEvent(new FocusEvent('blur'));
    });

    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith('wc-note-retry', 'blur 保存に失敗する下書き', {
      recordUndo: true,
      previousNote: '',
    });
  });
});

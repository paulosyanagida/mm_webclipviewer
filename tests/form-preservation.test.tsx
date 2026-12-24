import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ClipItem } from '../src/core/types/clip';
import { type AppSettings, DEFAULT_APP_SETTINGS } from '../src/core/types/clip';
import { InspectorPane } from '../src/ui/InspectorPane';
import { LeftNav } from '../src/ui/LeftNav';
import { SettingsDialog } from '../src/ui/SettingsDialog';

function clipItemFixture(): ClipItem {
  return {
    id: 'item-1',
    title: 'Fixture Item',
    host: 'example.test',
    url: 'https://example.test/article',
    format: 'html',
    saved: '2026-12-15T09:00:00Z',
    updated: '2026-12-15T09:00:00Z',
    collection: 'unsorted',
    tags: [],
    unread: true,
    fav: false,
    path: 'clips/item-1',
    excerpt: '',
    size: '1 KB',
    body: 'body',
  } as ClipItem;
}

function renderInspector(overrides: Record<string, unknown> = {}) {
  const props = {
    tab: 'info' as const,
    item: clipItemFixture(),
    collections: [],
    knownTags: [],
    allEntries: [],
    bundleChildren: [],
    markers: [],
    note: '',
    links: { outgoing: [], backlinks: [] },
    externalNoteConflict: null,
    capabilities: null,
    focusedMarkerId: null,
    focusTagInputSeq: 0,
    onClose: () => {},
    onCreateMarker: async () => null,
    onUpdateMarkerColor: async () => true,
    onUpdateMarkerNote: async () => true,
    onDeleteMarker: async () => true,
    onDeleteAllMarkers: async () => true,
    onSaveNote: async () => true,
    onMoveCollection: async () => true,
    onAddTag: async () => true,
    onRemoveTag: async () => true,
    onUpdateUrl: async () => true,
    onAddLink: async () => true,
    onRemoveLink: async () => true,
    onSelectItem: () => {},
    onSelectBundleChild: () => {},
    onCheckExternalNoteChange: async () => true,
    onResolveExternalConflict: async () => true,
    onOpenExternalEditor: async () => {},
    onRevealInFinder: async () => {},
    onCopyText: () => {},
    ...overrides,
  };
  return render(<InspectorPane {...props} />);
}

describe('Slice 1D: form input preservation on save failure (REQ-KBD-03)', () => {
  it('keeps the URL editor open with the draft when the URL save fails', async () => {
    const onUpdateUrl = vi.fn().mockResolvedValue(false);
    renderInspector({ onUpdateUrl });

    fireEvent.click(screen.getAllByLabelText('URL を編集').at(-1) as HTMLElement);
    const input = document.querySelector('input.vw-inline-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'https://example.test/new-url' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(onUpdateUrl).toHaveBeenCalledWith('item-1', 'https://example.test/new-url');
    });
    await waitFor(() => {
      const stillEditing = document.querySelector('input.vw-inline-input') as HTMLInputElement;
      expect(stillEditing.value).toBe('https://example.test/new-url');
    });
  });

  it('closes the URL editor only when the save succeeds', async () => {
    const onUpdateUrl = vi.fn().mockResolvedValue(true);
    renderInspector({ onUpdateUrl });

    fireEvent.click(screen.getAllByLabelText('URL を編集').at(-1) as HTMLElement);
    const input = document.querySelector('input.vw-inline-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'https://example.test/new-url' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(document.querySelector('input.vw-inline-input')).toBeNull();
    });
  });

  it('keeps the typed tag when adding it fails', async () => {
    const onAddTag = vi.fn().mockResolvedValue(false);
    renderInspector({ onAddTag });

    fireEvent.click(screen.getByLabelText('タグを追加'));
    const input = screen.getByPlaceholderText('タグ名を入力して Enter…') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'important' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(onAddTag).toHaveBeenCalledWith('item-1', 'important');
    });
    await waitFor(() => {
      const typed = screen.getByPlaceholderText('タグ名を入力して Enter…') as HTMLInputElement;
      expect(typed.value).toBe('important');
    });
  });

  it('clears the typed tag only when adding it succeeds', async () => {
    const onAddTag = vi.fn().mockResolvedValue(true);
    renderInspector({ onAddTag });

    fireEvent.click(screen.getByLabelText('タグを追加'));
    const input = screen.getByPlaceholderText('タグ名を入力して Enter…') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'important' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    // Success clears the draft AND closes the picker, so the input unmounts entirely.
    await waitFor(() => {
      expect(screen.queryByPlaceholderText('タグ名を入力して Enter…')).toBeNull();
    });
  });
});

describe('Slice 1D: LeftNav collection creation input retention (REQ-KBD-03)', () => {
  function renderNav(onCreateCollection: (name: string) => Promise<boolean>) {
    return render(
      <LeftNav
        nav="all"
        collections={[]}
        knownTags={[]}
        navCounts={null}
        onSelectNav={() => {}}
        onCreateCollection={onCreateCollection}
      />,
    );
  }

  it('keeps the typed collection name when creation fails', async () => {
    const onCreateCollection = vi.fn().mockResolvedValue(false);
    renderNav(onCreateCollection);

    fireEvent.click(screen.getByLabelText('コレクションを追加'));
    const input = screen.getByLabelText('新しいコレクション名') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '読みたい本' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(onCreateCollection).toHaveBeenCalledWith('読みたい本');
    });
    await waitFor(() => {
      const stillTyping = screen.getByLabelText('新しいコレクション名') as HTMLInputElement;
      expect(stillTyping.value).toBe('読みたい本');
    });
  });

  it('clears the input only when creation succeeds', async () => {
    const onCreateCollection = vi.fn().mockResolvedValue(true);
    renderNav(onCreateCollection);

    fireEvent.click(screen.getByLabelText('コレクションを追加'));
    const input = screen.getByLabelText('新しいコレクション名') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '読みたい本' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.queryByLabelText('新しいコレクション名')).toBeNull();
    });
  });
});

describe('Slice 1D: settings save failure notification (REQ-DATA-03)', () => {
  function renderSettings(onUpdateSettings: (patch: Partial<AppSettings>) => Promise<boolean>) {
    return render(
      <SettingsDialog
        open
        settings={DEFAULT_APP_SETTINGS}
        capabilities={null}
        lastBackup={null}
        onClose={() => {}}
        onUpdateSettings={onUpdateSettings}
        onExportBackup={async () => null}
        onClearCache={async () => {}}
        onOpenImportDialog={() => {}}
      />,
    );
  }

  it('surfaces exactly one failure notification when an instant theme change fails to save', async () => {
    const onUpdateSettings = vi.fn().mockResolvedValue(false);
    renderSettings(onUpdateSettings);

    fireEvent.click(screen.getByText('表示'));
    fireEvent.click(screen.getByText('Light'));

    await waitFor(() => {
      expect(onUpdateSettings).toHaveBeenCalledWith({ theme: 'Light' });
    });
    await waitFor(() => {
      const failures = screen.getAllByText('設定の保存に失敗しました');
      expect(failures).toHaveLength(1);
    });
  });

  it('stays silent when the instant theme change succeeds', async () => {
    const onUpdateSettings = vi.fn().mockResolvedValue(true);
    renderSettings(onUpdateSettings);

    fireEvent.click(screen.getByText('表示'));
    fireEvent.click(screen.getByText('Light'));

    await waitFor(() => {
      expect(onUpdateSettings).toHaveBeenCalledWith({ theme: 'Light' });
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText('設定の保存に失敗しました')).toBeNull();
  });
});

describe('Slice 1D: quote memo editor retention (REQ-KBD-03)', () => {
  const markerFixture = {
    id: 'm-1',
    itemId: 'item-1',
    order: 1,
    color: 'yellow' as const,
    quote: 'quoted text',
    note: 'existing memo',
    anchor: '',
    created: '2026-12-15T09:00:00Z',
  };

  function renderQuotes(onUpdateMarkerNote: (i: string, m: string, n: string) => Promise<boolean>) {
    return renderInspector({ tab: 'quotes', markers: [markerFixture], onUpdateMarkerNote });
  }

  it('keeps the quote memo editor open with the draft when the save fails', async () => {
    const onUpdateMarkerNote = vi.fn().mockResolvedValue(false);
    renderQuotes(onUpdateMarkerNote);

    fireEvent.click(screen.getByLabelText('引用メモを編集'));
    const input = screen.getByLabelText('引用メモを編集') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'rewritten memo' } });
    fireEvent.blur(input);

    await waitFor(() => {
      expect(onUpdateMarkerNote).toHaveBeenCalledWith('item-1', 'm-1', 'rewritten memo');
    });
    await waitFor(() => {
      const stillEditing = document.querySelector(
        'textarea.vw-qcard-note-input',
      ) as HTMLTextAreaElement | null;
      expect(stillEditing).not.toBeNull();
      expect(stillEditing?.value).toBe('rewritten memo');
    });
  });

  it('closes the quote memo editor only when the save succeeds', async () => {
    const onUpdateMarkerNote = vi.fn().mockResolvedValue(true);
    renderQuotes(onUpdateMarkerNote);

    fireEvent.click(screen.getByLabelText('引用メモを編集'));
    const input = screen.getByLabelText('引用メモを編集') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'rewritten memo' } });
    fireEvent.blur(input);

    await waitFor(() => {
      expect(document.querySelector('textarea.vw-qcard-note-input')).toBeNull();
    });
  });
});

describe('Slice 1D: link picker retention (REQ-KBD-03)', () => {
  function linkEntries() {
    return [
      {
        item: { ...clipItemFixture(), id: 'item-2', title: 'Candidate Target', host: 'other.test' },
        quoteCount: 0,
        hasNote: false,
        matchReason: '',
      },
    ] as never;
  }

  function renderLinks(onAddLink: (s: string, t: string) => Promise<boolean>) {
    return renderInspector({ tab: 'links', allEntries: linkEntries(), onAddLink });
  }

  it('keeps the link picker open with the query when adding the link fails', async () => {
    const onAddLink = vi.fn().mockResolvedValue(false);
    renderLinks(onAddLink);

    fireEvent.click(screen.getByLabelText('リンクを追加'));
    const input = screen.getByLabelText('リンク先を検索') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Candidate' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(onAddLink).toHaveBeenCalledWith('item-1', 'item-2');
    });
    await waitFor(() => {
      const stillTyping = screen.getByLabelText('リンク先を検索') as HTMLInputElement;
      expect(stillTyping.value).toBe('Candidate');
    });
  });

  it('closes the link picker only when adding the link succeeds', async () => {
    const onAddLink = vi.fn().mockResolvedValue(true);
    renderLinks(onAddLink);

    fireEvent.click(screen.getByLabelText('リンクを追加'));
    const input = screen.getByLabelText('リンク先を検索') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Candidate' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.queryByLabelText('リンク先を検索')).toBeNull();
    });
  });
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IngestClipResult } from '../src/core/types/clip';
import { ImportDialog } from '../src/ui/ImportDialog';

describe('ImportDialog local binary ingest contract', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes the original PDF bytes to the backend instead of only a description (REQ-DATA-01, REQ-INGEST-01)', async () => {
    const onIngestClip = vi.fn(async (input): Promise<IngestClipResult> => {
      void input;
      return {
        status: 'created',
        canonicalUrl: 'file:///local/paper.pdf',
        item: {
          id: 'wc-pdf-1',
          title: 'paper',
          host: 'local',
          url: 'file:///local/paper.pdf',
          format: 'pdf',
          saved: '2026-12-16',
          updated: '2026-12-16',
          collection: '未分類',
          tags: [],
          unread: true,
          fav: false,
          path: 'clips/2026/12/16/wc-pdf-1/',
          excerpt: 'PDF',
          size: '4 B',
          body: 'PDF',
        },
      };
    });
    render(
      <ImportDialog
        open
        collections={[]}
        maxImportSizeMb={100}
        initialFile={null}
        onClose={() => {}}
        onIngestClip={onIngestClip}
        onOpenExistingItem={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'ローカルファイル' }));
    const pdfFile = new File([new Uint8Array([37, 80, 68, 70])], 'paper.pdf', {
      type: 'application/pdf',
    });
    fireEvent.drop(screen.getByLabelText('ファイルドロップ領域'), {
      dataTransfer: { files: [pdfFile] },
    });
    await screen.findByText(/選択中: paper\.pdf/);
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));

    await waitFor(() => {
      expect(onIngestClip).toHaveBeenCalledTimes(1);
    });
    const input = onIngestClip.mock.calls[0]?.[0];
    expect(input?.fileName).toBe('paper.pdf');
    expect(input?.format).toBe('pdf');
    expect(input?.originalFileBytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(input?.originalFileBytes ?? [])).toEqual([37, 80, 68, 70]);
  });

  it('forces oversized files to link-only without reading original bytes even if the checkbox is unchecked (REQ-INGEST-03)', async () => {
    const onIngestClip = vi.fn(async (input): Promise<IngestClipResult> => {
      void input;
      return {
        status: 'created',
        canonicalUrl: 'file:///local/large.pdf',
        item: {
          id: 'wc-large-pdf-1',
          title: 'large',
          host: 'local',
          url: 'file:///local/large.pdf',
          format: 'pdf',
          saved: '2026-12-16',
          updated: '2026-12-16',
          collection: '未分類',
          tags: [],
          unread: true,
          fav: false,
          path: '',
          excerpt: 'large PDF',
          size: '1 MB',
          body: 'large PDF',
          linkOnly: true,
        },
      };
    });
    const arrayBufferSpy = vi.spyOn(Blob.prototype, 'arrayBuffer');
    render(
      <ImportDialog
        open
        collections={[]}
        maxImportSizeMb={1}
        initialFile={null}
        onClose={() => {}}
        onIngestClip={onIngestClip}
        onOpenExistingItem={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'ローカルファイル' }));
    const oversizedFile = new File([new Uint8Array(1024 * 1024 + 1)], 'large.pdf', {
      type: 'application/pdf',
    });
    fireEvent.drop(screen.getByLabelText('ファイルドロップ領域'), {
      dataTransfer: { files: [oversizedFile] },
    });
    await screen.findByText(/選択中: large\.pdf/);

    const linkOnlyCheckbox = screen.getByRole('checkbox', { name: /リンクのみ保存/ });
    expect(linkOnlyCheckbox).toBeChecked();
    (linkOnlyCheckbox as HTMLInputElement).disabled = false;
    fireEvent.click(linkOnlyCheckbox);
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));

    await waitFor(() => {
      expect(onIngestClip).toHaveBeenCalledTimes(1);
    });
    const input = onIngestClip.mock.calls[0]?.[0];
    expect(input?.linkOnly).toBe(true);
    expect(input?.originalFileBytes).toBeUndefined();
    expect(arrayBufferSpy).not.toHaveBeenCalled();
  });

  it('does not read original bytes in Portable mode because they are not persisted (REQ-DUAL-03a, REQ-INGEST-03)', async () => {
    const onIngestClip = vi.fn(async (input): Promise<IngestClipResult> => {
      void input;
      return {
        status: 'created',
        canonicalUrl: 'file:///local/paper.pdf',
        item: {
          id: 'wc-portable-pdf-1',
          title: 'paper',
          host: 'local',
          url: 'file:///local/paper.pdf',
          format: 'pdf',
          saved: '2026-12-16',
          updated: '2026-12-16',
          collection: '未分類',
          tags: [],
          unread: true,
          fav: false,
          path: 'clips/2026/12/16/wc-portable-pdf-1/',
          excerpt: 'PDF',
          size: '4 B',
          body: 'PDF',
        },
      };
    });
    const arrayBufferSpy = vi.spyOn(Blob.prototype, 'arrayBuffer');
    render(
      <ImportDialog
        open
        runtime="singlehtml-memory"
        collections={[]}
        maxImportSizeMb={100}
        initialFile={null}
        onClose={() => {}}
        onIngestClip={onIngestClip}
        onOpenExistingItem={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'ローカルファイル' }));
    const pdfFile = new File([new Uint8Array([37, 80, 68, 70])], 'paper.pdf', {
      type: 'application/pdf',
    });
    fireEvent.drop(screen.getByLabelText('ファイルドロップ領域'), {
      dataTransfer: { files: [pdfFile] },
    });
    await screen.findByText(/選択中: paper\.pdf/);
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));

    await waitFor(() => {
      expect(onIngestClip).toHaveBeenCalledTimes(1);
    });
    const input = onIngestClip.mock.calls[0]?.[0];
    expect(input?.sizeBytes).toBe(pdfFile.size);
    expect(input?.originalFileBytes).toBeUndefined();
    expect(arrayBufferSpy).not.toHaveBeenCalled();
  });

  it('warns that Portable mode ingest is session-only and patch export does not include the original binary (REQ-DUAL-03a)', () => {
    render(
      <ImportDialog
        open
        runtime="singlehtml-memory"
        collections={[]}
        maxImportSizeMb={100}
        initialFile={null}
        onClose={() => {}}
        onIngestClip={async () => {
          throw new Error('not used');
        }}
        onOpenExistingItem={() => {}}
      />,
    );

    expect(screen.getByText(/Portable mode の取り込みはセッション限定/)).toBeInTheDocument();
    expect(screen.getByText(/原本バイナリは差分パッチに含まれません/)).toBeInTheDocument();
  });
});

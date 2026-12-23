import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClipItem, IngestClipResult } from '../src/core/types/clip';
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
        onCheckDuplicate={async () => null}
        onStageAsset={async (blob) => {
          expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([37, 80, 68, 70]);
          return 'tok-pdf';
        }}
        onDiscardAsset={async () => {}}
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
    // Original bytes reach the backend through the staged asset token, not inline (Slice 1B).
    expect(input?.assetToken).toBe('tok-pdf');
    expect(input?.originalFileBytes).toBeUndefined();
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
        onCheckDuplicate={async () => null}
        onStageAsset={async () => 'tok-large'}
        onDiscardAsset={async () => {}}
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
        onCheckDuplicate={async () => null}
        onStageAsset={async () => null}
        onDiscardAsset={async () => {}}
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
        onCheckDuplicate={async () => null}
        onStageAsset={async () => null}
        onDiscardAsset={async () => {}}
        onOpenExistingItem={() => {}}
      />,
    );

    expect(screen.getByText(/Portable mode の取り込みはセッション限定/)).toBeInTheDocument();
    expect(screen.getByText(/原本バイナリは差分パッチに含まれません/)).toBeInTheDocument();
  });
});

describe('ImportDialog Slice 1B probe/stage/discard flow', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const dupItem: ClipItem = {
    id: 'wc-dup-1',
    title: 'existing paper',
    host: 'local',
    url: 'file:///local/paper.pdf',
    format: 'pdf',
    saved: '2026-12-16',
    updated: '2026-12-16',
    collection: '未分類',
    tags: [],
    unread: true,
    fav: false,
    path: 'clips/2026/12/16/wc-dup-1/',
    excerpt: 'PDF',
    size: '4 B',
    body: 'PDF',
  };

  const createdResult = (input: { url?: string }): IngestClipResult => ({
    status: 'created',
    canonicalUrl: input.url ?? 'file:///local/paper.pdf',
    item: { ...dupItem, id: 'wc-new-1' },
  });

  function renderDialog(overrides: Record<string, unknown> = {}) {
    const props = {
      open: true,
      collections: [],
      maxImportSizeMb: 100,
      initialFile: null,
      onClose: vi.fn(),
      onIngestClip: vi.fn(async (input: { url?: string }) => createdResult(input)),
      onOpenExistingItem: vi.fn(),
      ...overrides,
    };
    // biome-ignore lint/suspicious/noExplicitAny: test harness prop assembly
    render(<ImportDialog {...(props as any)} />);
    return props;
  }

  async function dropPdf(name = 'paper.pdf') {
    fireEvent.click(screen.getByRole('tab', { name: 'ローカルファイル' }));
    const pdfFile = new File([new Uint8Array([37, 80, 68, 70])], name, {
      type: 'application/pdf',
    });
    fireEvent.drop(screen.getByLabelText('ファイルドロップ領域'), {
      dataTransfer: { files: [pdfFile] },
    });
    await screen.findByText(new RegExp(`選択中: ${name.replace('.', '.')}`));
    return pdfFile;
  }

  it('probes duplicates metadata-only without staging bytes or calling ingest (ADR-07, Slice 1B)', async () => {
    const arrayBufferSpy = vi.spyOn(Blob.prototype, 'arrayBuffer');
    const onCheckDuplicate = vi.fn(async () => ({ item: dupItem, canonicalUrl: dupItem.url }));
    const onStageAsset = vi.fn(async () => 'tok-1');
    const props = renderDialog({ onCheckDuplicate, onStageAsset });
    await dropPdf();

    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));

    await screen.findByText(/同じ URL のクリップが既に存在します/);
    expect(onCheckDuplicate).toHaveBeenCalledWith('file:///local/paper.pdf');
    expect(onStageAsset).not.toHaveBeenCalled();
    expect(props.onIngestClip).not.toHaveBeenCalled();
    expect(arrayBufferSpy).not.toHaveBeenCalled();
  });

  it('stages the asset once and ingests with the token when no duplicate exists (Slice 1B)', async () => {
    const onCheckDuplicate = vi.fn(async () => null);
    const onStageAsset = vi.fn(async () => 'tok-1');
    const props = renderDialog({ onCheckDuplicate, onStageAsset });
    await dropPdf();

    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));

    await waitFor(() => {
      expect(props.onIngestClip).toHaveBeenCalledTimes(1);
    });
    expect(onStageAsset).toHaveBeenCalledTimes(1);
    const input = props.onIngestClip.mock.calls[0]?.[0] as {
      assetToken?: string;
      originalFileBytes?: unknown;
    };
    expect(input.assetToken).toBe('tok-1');
    expect(input.originalFileBytes).toBeUndefined();
  });

  it('reuses the staged token on retry after a failed ingest without re-transferring (Slice 1B)', async () => {
    const onCheckDuplicate = vi.fn(async () => null);
    const onStageAsset = vi.fn(async () => 'tok-retry');
    let attempts = 0;
    const onIngestClip = vi.fn(async (_input: unknown) => {
      attempts += 1;
      if (attempts === 1) throw new Error('disk write failed');
      return createdResult({});
    });
    renderDialog({ onCheckDuplicate, onStageAsset, onIngestClip });
    await dropPdf();

    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    await screen.findByText('disk write failed');
    expect(onStageAsset).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    await waitFor(() => {
      expect(onIngestClip).toHaveBeenCalledTimes(2);
    });
    expect(onStageAsset).toHaveBeenCalledTimes(1);
    const second = onIngestClip.mock.calls[1]?.[0] as unknown as { assetToken?: string };
    expect(second.assetToken).toBe('tok-retry');
  });

  it('never attaches a file-mode staged token to a URL-mode ingest (Slice 1B)', async () => {
    let fileAttempts = 0;
    const onIngestClip = vi.fn(async (_input: unknown) => {
      fileAttempts += 1;
      if (fileAttempts === 1) throw new Error('transient disk failure');
      return createdResult({});
    });
    const onDiscardAsset = vi.fn(async (_token: string) => {});
    render(
      <ImportDialog
        open
        collections={[]}
        maxImportSizeMb={100}
        initialFile={null}
        onClose={() => {}}
        onIngestClip={onIngestClip}
        onCheckDuplicate={async () => null}
        onStageAsset={async () => 'tok-file-asset'}
        onDiscardAsset={onDiscardAsset}
        onOpenExistingItem={() => {}}
      />,
    );

    // Stage a file asset through a failing ingest so the token is retained for retry.
    fireEvent.click(screen.getByRole('tab', { name: 'ローカルファイル' }));
    const pdfFile = new File([new Uint8Array([37, 80, 68, 70])], 'paper.pdf', {
      type: 'application/pdf',
    });
    fireEvent.drop(screen.getByLabelText('ファイルドロップ領域'), {
      dataTransfer: { files: [pdfFile] },
    });
    await screen.findByText(/選択中: paper\.pdf/);
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    await screen.findByText('transient disk failure');

    // Switch to URL mode and ingest a URL instead: the file token must not leak into it.
    fireEvent.click(screen.getByRole('tab', { name: 'URL を追加' }));
    fireEvent.change(screen.getByLabelText('URL'), {
      target: { value: 'https://example.com/article' },
    });
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    await waitFor(() => {
      expect(onIngestClip).toHaveBeenCalledTimes(2);
    });
    const urlInput = onIngestClip.mock.calls[1]?.[0] as unknown as {
      assetToken?: string;
      url?: string;
    };
    expect(urlInput.url).toBe('https://example.com/article');
    expect(urlInput.assetToken).toBeUndefined();
  });

  it('releases an unused staged token when a different successful ingest closes the dialog (Slice 1B)', async () => {
    let fileAttempts = 0;
    const onIngestClip = vi.fn(async (_input: unknown) => {
      fileAttempts += 1;
      if (fileAttempts === 1) throw new Error('transient disk failure');
      return createdResult({});
    });
    const onDiscardAsset = vi.fn(async (_token: string) => {});
    render(
      <ImportDialog
        open
        collections={[]}
        maxImportSizeMb={100}
        initialFile={null}
        onClose={() => {}}
        onIngestClip={onIngestClip}
        onCheckDuplicate={async () => null}
        onStageAsset={async () => 'tok-file-asset'}
        onDiscardAsset={onDiscardAsset}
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
    await screen.findByText('transient disk failure');

    fireEvent.click(screen.getByRole('tab', { name: 'URL を追加' }));
    fireEvent.change(screen.getByLabelText('URL'), {
      target: { value: 'https://example.com/other' },
    });
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    await waitFor(() => {
      expect(onIngestClip).toHaveBeenCalledTimes(2);
    });
    // The successful URL ingest did not consume the file token server-side, so it must be
    // released explicitly instead of leaking until the TTL sweep.
    await waitFor(() => {
      expect(onDiscardAsset).toHaveBeenCalledWith('tok-file-asset');
    });
  });

  it('rejects non-UTF-8 SVG instead of storing replacement-mangled bytes (Slice 1B review)', async () => {
    const onStageAsset = vi.fn(async (_blob: Blob) => 'tok-should-not-stage');
    const onIngestClip = vi.fn(async (_input: unknown) => createdResult({}));
    render(
      <ImportDialog
        open
        collections={[]}
        maxImportSizeMb={100}
        initialFile={null}
        onClose={() => {}}
        onIngestClip={onIngestClip}
        onCheckDuplicate={async () => null}
        onStageAsset={onStageAsset}
        onDiscardAsset={async () => {}}
        onOpenExistingItem={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'ローカルファイル' }));
    // Windows-1252 style bytes: 0xE9 (é) is invalid standalone UTF-8.
    const brokenBytes = new Uint8Array([
      ...new TextEncoder().encode('<svg><text>Caf'),
      0xe9,
      ...new TextEncoder().encode('</text></svg>'),
    ]);
    const svgFile = new File([brokenBytes], 'label.svg', { type: 'image/svg+xml' });
    fireEvent.drop(screen.getByLabelText('ファイルドロップ領域'), {
      dataTransfer: { files: [svgFile] },
    });
    // The load must surface a failure and force link-only instead of silently mangling.
    await waitFor(() => {
      expect(screen.getByRole('checkbox', { name: /リンクのみ/ })).toBeChecked();
    });
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    // REQ-INGEST-03 safe degradation: the save proceeds link-only and the mangled original
    // bytes are never staged.
    await waitFor(() => {
      expect(onIngestClip).toHaveBeenCalledTimes(1);
    });
    expect(onStageAsset).not.toHaveBeenCalled();
    const input = onIngestClip.mock.calls[0]?.[0] as unknown as {
      linkOnly?: boolean;
      assetToken?: string;
      originalHtml?: string;
    };
    expect(input.linkOnly).toBe(true);
    expect(input.assetToken).toBeUndefined();
    expect(input.originalHtml).toBeUndefined();
  });

  it('never stages the previous SVG text for a newly selected file (Slice 1B review)', async () => {
    const stagedBlobs: string[] = [];
    const onStageAsset = vi.fn(async (blob: Blob) => {
      stagedBlobs.push(await blob.text());
      return 'tok-svg';
    });
    const onIngestClip = vi.fn(async (_input: unknown) => createdResult({}));
    render(
      <ImportDialog
        open
        collections={[]}
        maxImportSizeMb={100}
        initialFile={null}
        onClose={() => {}}
        onIngestClip={onIngestClip}
        onCheckDuplicate={async () => null}
        onStageAsset={onStageAsset}
        onDiscardAsset={async () => {}}
        onOpenExistingItem={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'ローカルファイル' }));
    const first = new File(['<svg><text>first</text></svg>'], 'first.svg', {
      type: 'image/svg+xml',
    });
    fireEvent.drop(screen.getByLabelText('ファイルドロップ領域'), {
      dataTransfer: { files: [first] },
    });
    await screen.findByText(/選択中: first\.svg/);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '取り込む' })).not.toBeDisabled();
    });

    // Replace with a second SVG whose decode is still pending, then submit immediately.
    let resolveSecond: (value: ArrayBuffer) => void = () => {};
    const secondBytes = new TextEncoder().encode('<svg><text>second</text></svg>');
    const second = new File([secondBytes], 'second.svg', {
      type: 'image/svg+xml',
    });
    Object.defineProperty(second, 'arrayBuffer', {
      value: () =>
        new Promise<ArrayBuffer>((resolve) => {
          resolveSecond = resolve;
        }),
    });
    fireEvent.drop(screen.getByLabelText('ファイルドロップ領域'), {
      dataTransfer: { files: [second] },
    });
    await screen.findByText(/選択中: second\.svg/);

    // Submission must be blocked while the replacement file is still loading.
    expect(screen.getByRole('button', { name: '取り込む' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    expect(onIngestClip).not.toHaveBeenCalled();

    // Once the read completes, the staged bytes are the SECOND file's content.
    resolveSecond(secondBytes.buffer as ArrayBuffer);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '取り込む' })).not.toBeDisabled();
    });
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    await waitFor(() => {
      expect(onIngestClip).toHaveBeenCalledTimes(1);
    });
    expect(stagedBlobs).toEqual(['<svg><text>second</text></svg>']);
  });

  it('never associates a staged token with a replacement file selected mid-submission (Slice 1B review round 3)', async () => {
    let resolveStaging: (token: string) => void = () => {};
    const onStageAsset = vi.fn(
      async () =>
        new Promise<string>((resolve) => {
          resolveStaging = resolve;
        }),
    );
    const onDiscardAsset = vi.fn(async () => {});
    const ingestInputs: Array<{ fileName?: string | undefined; assetToken?: string | undefined }> =
      [];
    const onIngestClip = vi.fn(async (input: { fileName?: string; assetToken?: string }) => {
      ingestInputs.push({ fileName: input.fileName, assetToken: input.assetToken });
      if (ingestInputs.length === 1) {
        throw new Error('ingest failed');
      }
      return createdResult({});
    });
    render(
      <ImportDialog
        open
        collections={[]}
        maxImportSizeMb={100}
        initialFile={null}
        onClose={() => {}}
        onIngestClip={onIngestClip}
        onCheckDuplicate={async () => null}
        onStageAsset={onStageAsset}
        onDiscardAsset={onDiscardAsset}
        onOpenExistingItem={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: 'ローカルファイル' }));
    const fileA = new File([new Uint8Array([65, 65, 65])], 'a.pdf', { type: 'application/pdf' });
    fireEvent.drop(screen.getByLabelText('ファイルドロップ領域'), {
      dataTransfer: { files: [fileA] },
    });
    await screen.findByText(/選択中: a\.pdf/);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '取り込む' })).not.toBeDisabled();
    });

    // Start the submission, then replace the file while asset staging is still in flight.
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    await waitFor(() => {
      expect(onStageAsset).toHaveBeenCalledTimes(1);
    });
    const fileB = new File([new Uint8Array([66, 66, 66])], 'b.pdf', { type: 'application/pdf' });
    fireEvent.drop(screen.getByLabelText('ファイルドロップ領域'), {
      dataTransfer: { files: [fileB] },
    });

    // Staging for file A resolves late; the first ingest fails, keeping the dialog open.
    resolveStaging('tok-a');
    await waitFor(() => {
      expect(ingestInputs).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '取り込む' })).not.toBeDisabled();
    });

    // Retry. Whatever file context the dialog is in, a token must never be paired with a
    // different file's metadata: B's name with A's bytes would corrupt the clip original.
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    await waitFor(() => {
      expect(ingestInputs.length).toBeGreaterThanOrEqual(2);
    });
    for (const input of ingestInputs) {
      expect(
        input.fileName === 'b.pdf' && input.assetToken === 'tok-a',
        `mismatched pairing: ${JSON.stringify(input)}`,
      ).toBe(false);
    }
  });

  it('discards the staged token when the dialog closes after staging (Slice 1B)', async () => {
    const onCheckDuplicate = vi.fn(async () => null);
    const onStageAsset = vi.fn(async () => 'tok-close');
    const onDiscardAsset = vi.fn(async () => {});
    const onIngestClip = vi.fn(async () => {
      throw new Error('ingest failed');
    });
    const props = renderDialog({ onCheckDuplicate, onStageAsset, onDiscardAsset, onIngestClip });
    await dropPdf();

    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    await screen.findByText('ingest failed');

    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }));
    await waitFor(() => {
      expect(onDiscardAsset).toHaveBeenCalledWith('tok-close');
    });
    expect(props.onClose).toHaveBeenCalled();
  });

  it('discards the staged token when the file is replaced (Slice 1B)', async () => {
    const onCheckDuplicate = vi.fn(async () => null);
    const onStageAsset = vi.fn(async () => 'tok-replace');
    const onDiscardAsset = vi.fn(async () => {});
    const onIngestClip = vi.fn(async () => {
      throw new Error('ingest failed');
    });
    renderDialog({ onCheckDuplicate, onStageAsset, onDiscardAsset, onIngestClip });
    await dropPdf('first.pdf');

    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    await screen.findByText('ingest failed');

    await dropPdf('second.pdf');
    await waitFor(() => {
      expect(onDiscardAsset).toHaveBeenCalledWith('tok-replace');
    });
  });

  it('stages sanitized SVG bytes identical to the display payload instead of the raw file (REQ-INGEST-04, Slice 1B)', async () => {
    const onCheckDuplicate = vi.fn(async () => null);
    let stagedBlobText = '';
    const onStageAsset = vi.fn(async (blob: Blob) => {
      stagedBlobText = await blob.text();
      return 'tok-svg';
    });
    const props = renderDialog({ onCheckDuplicate, onStageAsset });

    fireEvent.click(screen.getByRole('tab', { name: 'ローカルファイル' }));
    const dangerous =
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><text x="1" y="9">keep-me</text></svg>';
    const svgFile = new File([dangerous], 'diagram.svg', { type: 'image/svg+xml' });
    fireEvent.drop(screen.getByLabelText('ファイルドロップ領域'), {
      dataTransfer: { files: [svgFile] },
    });
    await screen.findByText(/選択中: diagram\.svg/);

    fireEvent.click(screen.getByRole('button', { name: '取り込む' }));
    await waitFor(() => {
      expect(props.onIngestClip).toHaveBeenCalledTimes(1);
    });
    expect(onStageAsset).toHaveBeenCalledTimes(1);
    expect(stagedBlobText).not.toContain('<script');
    expect(stagedBlobText).not.toContain('onload');
    expect(stagedBlobText).toContain('keep-me');
    const input = props.onIngestClip.mock.calls[0]?.[0] as {
      originalHtml?: string;
      assetToken?: string;
    };
    // display payload and staged original are the same sanitized data
    expect(input.originalHtml).toBe(stagedBlobText);
    expect(input.assetToken).toBe('tok-svg');
  });
});

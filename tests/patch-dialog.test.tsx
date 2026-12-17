import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { WebclipPatch } from '../src/core/types/clip';
import { PatchDialog } from '../src/ui/PatchDialog';

describe('PatchDialog patch scope disclosure', () => {
  it('shows detected out-of-scope change counts and full-export guidance (REQ-DUAL-03a)', async () => {
    const patch: WebclipPatch = {
      schema: 1,
      exportedAt: '2026-12-16T00:00:00Z',
      baseSnapshotAt: '2026-12-15T00:00:00Z',
      sourceRuntime: 'singlehtml-memory',
      items: [],
      outOfScope: {
        newItems: 1,
        contentItems: 2,
        removedItems: 3,
        structureChanges: 4,
      },
    };

    render(
      <PatchDialog
        open
        lastReport={null}
        onClose={() => {}}
        onExportPatch={async () => patch}
        onImportPatchJson={async () => ({
          appliedItems: 0,
          skippedItems: 0,
          updatedMarkers: 0,
          updatedNotes: 0,
          conflicts: [],
        })}
        onCopyText={() => {}}
      />,
    );

    await screen.findByText(/新規取り込み 1 件/);
    expect(screen.getByText(/URL・本文などの内容変更 2 件/)).toBeInTheDocument();
    expect(screen.getByText(/完全削除 3 件/)).toBeInTheDocument();
    expect(screen.getByText(/構造変更 4 件/)).toBeInTheDocument();
    expect(screen.getByText(/完全な持ち出しには Desktop バックアップ/)).toBeInTheDocument();
  });
});

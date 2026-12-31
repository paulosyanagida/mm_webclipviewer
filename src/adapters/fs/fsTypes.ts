/**
 * REQ-DUAL-03c / ADR-16 — minimal File System Access handle abstraction.
 *
 * The real browser `FileSystemDirectoryHandle`/`FileSystemFileHandle` satisfy these
 * interfaces structurally, while Vitest and Playwright can inject deterministic in-memory
 * trees. `src/ui/` never sees FS API details (layer boundary enforced by
 * `scripts/check-architecture.mjs`). The write surface mirrors the browser API exactly —
 * `create` options, `removeEntry`, and the `FileSystemWritableFileStream` subset —
 * so production handles need no adapter glue.
 */

export interface FsWritableFileStreamLite {
  write(data: string | Uint8Array | Blob): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

export interface FsFileHandleLite {
  readonly name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<FsWritableFileStreamLite>;
}

export interface FsDirectoryHandleLite {
  readonly name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<FsDirectoryHandleLite>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FsFileHandleLite>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
}

/**
 * REQ-DUAL-03c / ADR-16 — minimal File System Access handle abstraction.
 *
 * The real browser `FileSystemDirectoryHandle`/`FileSystemFileHandle` satisfy these
 * interfaces structurally, while Vitest and Playwright can inject deterministic in-memory
 * trees. Only the read surface Slice 3.2A needs is declared — `src/ui/` never sees FS API
 * details (layer boundary enforced by `scripts/check-architecture.mjs`).
 */

export interface FsFileHandleLite {
  readonly name: string;
  getFile(): Promise<File>;
}

export interface FsDirectoryHandleLite {
  readonly name: string;
  getDirectoryHandle(name: string): Promise<FsDirectoryHandleLite>;
  getFileHandle(name: string): Promise<FsFileHandleLite>;
}

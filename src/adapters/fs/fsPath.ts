/**
 * REQ-DUAL-03c / ADR-16 — fail-closed workspace-relative path resolution.
 *
 * `catalog.jsonl` paths (`path` / `cover_path` / `file_rel_path`) and item ids are external
 * input: a hostile or corrupt catalog must never let the backend escape the connected
 * workspace folder. Any segment that is empty (interior), `.` or `..`, any leading slash,
 * backslash, drive letter or NUL byte rejects the whole path.
 */
import type { FsDirectoryHandleLite, FsFileHandleLite, FsWritableFileStreamLite } from './fsTypes';

/**
 * Splits a workspace-relative POSIX-style path into validated segments, or returns `null`
 * when the path is unsafe. A single trailing slash (directory convention in `catalog.jsonl`)
 * is tolerated; interior empty segments are not.
 */
export function splitSafeRelativePath(rel: string): readonly string[] | null {
  if (typeof rel !== 'string' || rel.length === 0) return null;
  if (rel.includes('\\') || rel.includes('\u0000') || rel.includes('\n') || rel.includes('\r')) {
    return null;
  }
  if (/^[a-zA-Z]:/.test(rel)) return null;
  let parts = rel.split('/');
  // Tolerate exactly one trailing empty segment (trailing slash on directory paths).
  if (parts.length > 1 && parts[parts.length - 1] === '') {
    parts = parts.slice(0, -1);
  }
  if (parts.length === 0) return null;
  for (const seg of parts) {
    if (seg === '' || seg === '.' || seg === '..') return null;
  }
  return parts;
}

async function resolveDirectoryBySegments(
  root: FsDirectoryHandleLite,
  segments: readonly string[],
): Promise<FsDirectoryHandleLite | null> {
  let current: FsDirectoryHandleLite = root;
  for (const seg of segments) {
    try {
      current = await current.getDirectoryHandle(seg);
    } catch {
      return null;
    }
  }
  return current;
}

/** Resolves a workspace-relative directory path, or `null` when unsafe/missing. */
export async function resolveDirectory(
  root: FsDirectoryHandleLite,
  rel: string,
): Promise<FsDirectoryHandleLite | null> {
  const segments = splitSafeRelativePath(rel);
  if (!segments) return null;
  return resolveDirectoryBySegments(root, segments);
}

/** Resolves a workspace-relative file, or `null` when unsafe/missing. */
export async function resolveFileHandle(
  root: FsDirectoryHandleLite,
  rel: string,
): Promise<FsFileHandleLite | null> {
  const segments = splitSafeRelativePath(rel);
  if (!segments) return null;
  const fileName = segments[segments.length - 1];
  if (fileName === undefined) return null;
  const dirSegments = segments.slice(0, -1);
  const dir = await resolveDirectoryBySegments(root, dirSegments);
  if (!dir) return null;
  try {
    return await dir.getFileHandle(fileName);
  } catch {
    return null;
  }
}

/** Reads a workspace-relative UTF-8 text file, or `null` when unsafe/missing/unreadable. */
export async function readTextFile(
  root: FsDirectoryHandleLite,
  rel: string,
): Promise<string | null> {
  const handle = await resolveFileHandle(root, rel);
  if (!handle) return null;
  try {
    const file = await handle.getFile();
    return await file.text();
  } catch {
    return null;
  }
}

/** Reads a workspace-relative binary file as a `File` (Blob), or `null` when unsafe/missing. */
export async function readBinaryFile(
  root: FsDirectoryHandleLite,
  rel: string,
): Promise<File | null> {
  const handle = await resolveFileHandle(root, rel);
  if (!handle) return null;
  try {
    return await handle.getFile();
  } catch {
    return null;
  }
}

/**
 * Resolves a catalog `cover_path` to a workspace-relative path owned by the given clip
 * directory, mirroring the `resolveImageDisplaySrc` rules (Slice 1F-1):
 * - a bare clip-relative name (`cover.png`) resolves inside the clip directory;
 * - a workspace-relative path is accepted only when it stays inside the owning clip
 *   directory AND the remainder is a bare filename — references to other clips,
 *   `workspace-state.json`, parent traversal, or subdirectories reject fail-closed.
 * `itemPath` must already be in canonical trailing-slash form (or empty for link-only
 * items, which own no clip directory and therefore resolve nothing).
 */
export function resolveCoverImageRelPath(itemPath: string, coverPath: string): string | null {
  if (!itemPath || !coverPath) return null;
  const base = itemPath.endsWith('/') ? itemPath : `${itemPath}/`;
  let rel: string;
  if (coverPath.startsWith(base)) {
    rel = coverPath.slice(base.length);
  } else if (!coverPath.includes('/')) {
    rel = coverPath;
  } else {
    return null;
  }
  if (
    rel.length === 0 ||
    rel.includes('/') ||
    rel.includes('\\') ||
    rel.includes('\u0000') ||
    rel === '.' ||
    rel === '..' ||
    rel.includes('..')
  ) {
    return null;
  }
  return `${base}${rel}`;
}

// ---------------------------------------------------------------------------
// Slice 3.2B — fail-closed write surface.
//
// Every mutating helper validates the workspace-relative path through
// `splitSafeRelativePath` before touching a single handle, so a corrupt catalog or
// hostile caller can never write or delete outside the connected folder. Writes go
// through `createWritable`: if any `write()` rejects, `abort()` is attempted so the
// partial payload never becomes the committed file content (the browser implements
// writables over a swap file — aborting discards it).
// ---------------------------------------------------------------------------

/** Validates `rel` and throws a descriptive error when unsafe — writes never fail soft. */
function requireSafeSegments(rel: string): readonly string[] {
  const segments = splitSafeRelativePath(rel);
  if (!segments) {
    throw new Error(`安全でないワークスペース相対パスを拒否しました: ${JSON.stringify(rel)}`);
  }
  return segments;
}

async function resolveDirectoryForWrite(
  root: FsDirectoryHandleLite,
  segments: readonly string[],
  create: boolean,
): Promise<FsDirectoryHandleLite> {
  let current: FsDirectoryHandleLite = root;
  for (const seg of segments) {
    current = await current.getDirectoryHandle(seg, { create });
  }
  return current;
}

/** Creates (or reuses) every directory level of a workspace-relative directory path. */
export async function ensureDirectory(
  root: FsDirectoryHandleLite,
  rel: string,
): Promise<FsDirectoryHandleLite> {
  const segments = requireSafeSegments(rel);
  return resolveDirectoryForWrite(root, segments, true);
}

async function writableFileStream(
  root: FsDirectoryHandleLite,
  rel: string,
  createParents: boolean,
): Promise<FsWritableFileStreamLite> {
  const segments = requireSafeSegments(rel);
  const fileName = segments[segments.length - 1];
  if (fileName === undefined) throw new Error(`ファイル名のないパスを拒否しました: ${rel}`);
  const dir = await resolveDirectoryForWrite(root, segments.slice(0, -1), createParents);
  const handle = await dir.getFileHandle(fileName, { create: true });
  return handle.createWritable();
}

async function writeThroughWritable(
  writable: FsWritableFileStreamLite,
  data: string | Uint8Array | Blob,
): Promise<void> {
  try {
    await writable.write(data);
    await writable.close();
  } catch (err) {
    // Never let a partial payload settle as the file content.
    try {
      await writable.abort?.();
    } catch {
      // abort is best-effort — the original error is the meaningful one.
    }
    throw err;
  }
}

/**
 * Writes UTF-8 text to a workspace-relative file, creating parent directories as needed.
 * Throws on unsafe paths or I/O failure — callers decide whether the failure is fatal.
 */
export async function writeTextFile(
  root: FsDirectoryHandleLite,
  rel: string,
  text: string,
): Promise<void> {
  const writable = await writableFileStream(root, rel, true);
  await writeThroughWritable(writable, text);
}

/** Writes binary content to a workspace-relative file, creating parent directories. */
export async function writeBinaryFile(
  root: FsDirectoryHandleLite,
  rel: string,
  data: Uint8Array | Blob,
): Promise<void> {
  const writable = await writableFileStream(root, rel, true);
  await writeThroughWritable(writable, data);
}

/**
 * Removes a workspace-relative file or (recursively) directory. Returns `false` when the
 * entry does not exist — deletion of an already-absent companion is not an error — and
 * throws for unsafe paths or genuine I/O failures.
 */
export async function removeWorkspaceEntry(
  root: FsDirectoryHandleLite,
  rel: string,
  options: { recursive?: boolean } = {},
): Promise<boolean> {
  const segments = requireSafeSegments(rel);
  const name = segments[segments.length - 1];
  if (name === undefined) throw new Error(`削除対象名のないパスを拒否しました: ${rel}`);
  let dir: FsDirectoryHandleLite;
  try {
    dir = await resolveDirectoryForWrite(root, segments.slice(0, -1), false);
  } catch {
    return false;
  }
  try {
    await dir.removeEntry(name, { recursive: options.recursive === true });
    return true;
  } catch (err) {
    if (err instanceof Error && err.name === 'NotFoundError') return false;
    throw err;
  }
}

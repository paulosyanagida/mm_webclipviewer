/**
 * REQ-DUAL-03c / ADR-16 — fail-closed workspace-relative path resolution.
 *
 * `catalog.jsonl` paths (`path` / `cover_path` / `file_rel_path`) and item ids are external
 * input: a hostile or corrupt catalog must never let the backend escape the connected
 * workspace folder. Any segment that is empty (interior), `.` or `..`, any leading slash,
 * backslash, drive letter or NUL byte rejects the whole path.
 */
import type { FsDirectoryHandleLite, FsFileHandleLite } from './fsTypes';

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

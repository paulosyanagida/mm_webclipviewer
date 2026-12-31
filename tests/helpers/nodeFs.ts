/**
 * Slice 3.2C — real-disk `FsDirectoryHandleLite` over `node:fs/promises` (test-only).
 *
 * The cross-runtime round-trip suite must prove interop on REAL files in an isolated
 * temporary directory — the in-memory `virtualFs` tree cannot be shared with the Rust
 * `LibraryWorkspace` process. This adapter implements the exact structural interface the
 * `FsWorkspaceBackend` consumes, rooted at a real directory the caller creates and owns.
 * It never touches the real `~/Webclip` folder: the constructor root is always a
 * test-created temporary directory.
 */

import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  FsDirectoryHandleLite,
  FsFileHandleLite,
  FsWritableFileStreamLite,
} from '../../src/adapters/fs/fsTypes';

function notFound(kind: string, name: string): Error {
  const err = new Error(`The ${kind} '${name}' was not found`) as Error & { code?: string };
  err.name = 'NotFoundError';
  err.code = 'ENOENT';
  return err;
}

export function createNodeFsRoot(rootAbsPath: string): FsDirectoryHandleLite {
  function makeDirHandle(absPath: string, name: string): FsDirectoryHandleLite {
    return {
      name,
      async getDirectoryHandle(child: string, options?: { create?: boolean }) {
        const childPath = join(absPath, child);
        try {
          const info = await stat(childPath);
          if (!info.isDirectory()) throw notFound('directory', child);
        } catch (err) {
          if (
            (err as NodeJS.ErrnoException).code !== 'ENOENT' &&
            (err as Error).name !== 'NotFoundError'
          ) {
            throw err;
          }
          if (!options?.create) throw notFound('directory', child);
          await mkdir(childPath, { recursive: true });
        }
        return makeDirHandle(childPath, child);
      },
      async getFileHandle(child: string, options?: { create?: boolean }) {
        const childPath = join(absPath, child);
        try {
          const info = await stat(childPath);
          if (!info.isFile()) throw notFound('file', child);
        } catch (err) {
          if (
            (err as NodeJS.ErrnoException).code !== 'ENOENT' &&
            (err as Error).name !== 'NotFoundError'
          ) {
            throw err;
          }
          if (!options?.create) throw notFound('file', child);
          await writeFile(childPath, new Uint8Array());
        }
        return makeFileHandle(childPath, child);
      },
      async removeEntry(child: string, options?: { recursive?: boolean }) {
        const childPath = join(absPath, child);
        try {
          await rm(childPath, { recursive: options?.recursive === true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw notFound('entry', child);
          throw err;
        }
      },
    };
  }

  function makeFileHandle(absPath: string, name: string): FsFileHandleLite {
    return {
      name,
      async getFile(): Promise<File> {
        try {
          const bytes = await readFile(absPath);
          // Pass the Buffer VIEW, never its backing ArrayBuffer: Node may pool small
          // allocations (version-dependent), in which case `bytes.buffer` spans memory
          // beyond the file content and the read-back bytes diverge from what was
          // written — corrupting every byte-fingerprint comparison downstream.
          return new File([bytes], name);
        } catch {
          throw notFound('file', name);
        }
      },
      async createWritable(): Promise<FsWritableFileStreamLite> {
        const chunks: Uint8Array[] = [];
        return {
          async write(data: string | Uint8Array | Blob) {
            if (typeof data === 'string') {
              chunks.push(new TextEncoder().encode(data));
            } else if (data instanceof Uint8Array) {
              chunks.push(data);
            } else {
              chunks.push(new Uint8Array(await data.arrayBuffer()));
            }
          },
          async close() {
            const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }
            await writeFile(absPath, merged);
          },
        };
      },
    };
  }

  return makeDirHandle(rootAbsPath, rootAbsPath.split('/').pop() ?? 'workspace');
}

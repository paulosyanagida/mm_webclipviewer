/**
 * Deterministic in-memory File System Access handle tree for Vitest (REQ-DUAL-03c).
 * Implements the structural `FsDirectoryHandleLite`/`FsFileHandleLite` surface consumed by
 * `FsWorkspaceBackend`, so tests never touch the real `~/Webclip` folder.
 *
 * Slice 3.2B adds the write surface — `create` options, `createWritable`, `removeEntry` —
 * plus two test hooks:
 * - fault injection: `controls.failWritesFor(prefix)` makes every write whose
 *   workspace-relative path starts with `prefix` reject (permission/ENOSPC class);
 * - external mutation: `controls.writeExternal(rel, text)` / `removeExternal(rel)` modify
 *   the tree WITHOUT going through any handle, simulating Desktop or another process
 *   editing the workspace behind the backend's back (TD-13 conflict detection).
 */

import type {
  FsDirectoryHandleLite,
  FsFileHandleLite,
  FsWritableFileStreamLite,
} from '../../src/adapters/fs/fsTypes';

export type VirtualFsEntry = string | Uint8Array | VirtualFsDir;
export interface VirtualFsDir {
  [name: string]: VirtualFsEntry;
}

export interface VirtualFsControls {
  /** Makes writes under any workspace-relative path prefix reject with `NotAllowedError`. */
  failWritesFor(prefix: string): void;
  /** Clears every registered write failure. */
  clearWriteFailures(): void;
  /** External-write simulation: direct tree mutation bypassing the backend entirely. */
  writeExternal(rel: string, content: string | Uint8Array): void;
  /** External-delete simulation. */
  removeExternal(rel: string): void;
  /** Reads raw tree content for assertions (undefined when absent). */
  readRaw(rel: string): string | Uint8Array | undefined;
  /** Lists the workspace-relative paths of every file in the tree (test diagnostics). */
  listFiles(): string[];
}

function isDir(entry: VirtualFsEntry): entry is VirtualFsDir {
  return typeof entry === 'object' && !(entry instanceof Uint8Array);
}

function fileContent(entry: string | Uint8Array): BlobPart {
  return entry instanceof Uint8Array ? (entry.slice().buffer as ArrayBuffer) : entry;
}

function notFound(kind: string, name: string): Error {
  const err = new Error(`The ${kind} '${name}' was not found`) as Error & { code?: number };
  err.name = 'NotFoundError';
  return err;
}

function notAllowed(name: string): Error {
  const err = new Error(`Writing '${name}' was rejected by injected failure`) as Error & {
    code?: number;
  };
  err.name = 'NotAllowedError';
  return err;
}

/** Root handle with test controls attached — structurally assignable to `FsDirectoryHandleLite`. */
export type VirtualFsRoot = FsDirectoryHandleLite & { readonly controls: VirtualFsControls };

export function createVirtualFsRoot(tree: VirtualFsDir, rootName = 'TestWorkspace'): VirtualFsRoot {
  const failingPrefixes: string[] = [];

  const joinPath = (base: string, name: string) => (base ? `${base}/${name}` : name);

  const failsAt = (rel: string) => failingPrefixes.some((prefix) => rel.startsWith(prefix));

  function buildFileHandle(name: string, dir: VirtualFsDir, rel: string): FsFileHandleLite {
    return {
      name,
      getFile(): Promise<File> {
        const entry = dir[name];
        if (entry === undefined || isDir(entry)) return Promise.reject(notFound('file', name));
        return Promise.resolve(
          new File([fileContent(entry)], name, {
            type: childTypeOf(name),
          }),
        );
      },
      createWritable(): Promise<FsWritableFileStreamLite> {
        if (failsAt(rel)) return Promise.reject(notAllowed(rel));
        // Buffering writable: content commits into the tree only on close(), mirroring the
        // browser swap-file semantics — abort() discards everything written so far.
        let buffer: (string | Uint8Array | Blob)[] = [];
        let closed = false;
        return Promise.resolve({
          write(data: string | Uint8Array | Blob): Promise<void> {
            if (closed) return Promise.reject(new Error('writable already closed'));
            if (failsAt(rel)) return Promise.reject(notAllowed(rel));
            buffer.push(data);
            return Promise.resolve();
          },
          async close(): Promise<void> {
            if (closed) return;
            closed = true;
            if (failsAt(rel)) return Promise.reject(notAllowed(rel));
            const parts: BlobPart[] = [];
            for (const chunk of buffer) {
              if (typeof chunk === 'string') parts.push(chunk);
              else if (chunk instanceof Uint8Array) parts.push(chunk.slice().buffer as ArrayBuffer);
              else parts.push(await chunk.arrayBuffer());
            }
            const blob = new Blob(parts);
            const text = await blob.text();
            // Binary fidelity: store as Uint8Array whenever the bytes are not valid UTF-8
            // round-trippable text — tests assert byte equality through readRaw.
            const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
            const reEncoded = new TextEncoder().encode(text);
            const isTextRoundTrip =
              bytes.length === reEncoded.length && bytes.every((b, i) => b === reEncoded[i]);
            dir[name] = isTextRoundTrip ? text : bytes;
            buffer = [];
          },
          abort(): Promise<void> {
            buffer = [];
            closed = true;
            return Promise.resolve();
          },
        });
      },
    };
  }

  function childTypeOf(name: string): string {
    if (name.endsWith('.png')) return 'image/png';
    if (name.endsWith('.pdf')) return 'application/pdf';
    if (name.endsWith('.mp4')) return 'video/mp4';
    if (name.endsWith('.epub')) return 'application/epub+zip';
    return 'text/plain';
  }

  function buildDir(name: string, dir: VirtualFsDir, rel: string): FsDirectoryHandleLite {
    return {
      name,
      getDirectoryHandle(
        childName: string,
        options?: { create?: boolean },
      ): Promise<FsDirectoryHandleLite> {
        const entry = dir[childName];
        if (entry !== undefined && isDir(entry)) {
          return Promise.resolve(buildDir(childName, entry, joinPath(rel, childName)));
        }
        if (entry !== undefined) return Promise.reject(notFound('directory', childName));
        if (options?.create) {
          const created: VirtualFsDir = {};
          dir[childName] = created;
          return Promise.resolve(buildDir(childName, created, joinPath(rel, childName)));
        }
        return Promise.reject(notFound('directory', childName));
      },
      getFileHandle(childName: string, options?: { create?: boolean }): Promise<FsFileHandleLite> {
        const entry = dir[childName];
        if (entry !== undefined && !isDir(entry)) {
          return Promise.resolve(buildFileHandle(childName, dir, joinPath(rel, childName)));
        }
        if (entry !== undefined) return Promise.reject(notFound('file', childName));
        if (options?.create) {
          dir[childName] = '';
          return Promise.resolve(buildFileHandle(childName, dir, joinPath(rel, childName)));
        }
        return Promise.reject(notFound('file', childName));
      },
      removeEntry(childName: string, options?: { recursive?: boolean }): Promise<void> {
        const entry = dir[childName];
        if (entry === undefined) return Promise.reject(notFound('entry', childName));
        if (isDir(entry) && options?.recursive !== true && Object.keys(entry).length > 0) {
          const err = new Error(`The directory '${childName}' is not empty`) as Error & {
            code?: number;
          };
          err.name = 'InvalidModificationError';
          return Promise.reject(err);
        }
        delete dir[childName];
        return Promise.resolve();
      },
    };
  }

  const walkTo = (rel: string): { parent: VirtualFsDir; name: string } | null => {
    const segments = rel.split('/').filter((s) => s.length > 0);
    if (segments.length === 0) return null;
    let current: VirtualFsDir = tree;
    for (const seg of segments.slice(0, -1)) {
      const entry: VirtualFsEntry | undefined = current[seg];
      if (entry === undefined || !isDir(entry)) return null;
      current = entry;
    }
    return { parent: current, name: segments[segments.length - 1] ?? '' };
  };

  const controls: VirtualFsControls = {
    failWritesFor(prefix: string): void {
      failingPrefixes.push(prefix);
    },
    clearWriteFailures(): void {
      failingPrefixes.length = 0;
    },
    writeExternal(rel: string, content: string | Uint8Array): void {
      const segments = rel.split('/').filter((s) => s.length > 0);
      let current: VirtualFsDir = tree;
      for (const seg of segments.slice(0, -1)) {
        const entry = current[seg];
        if (entry !== undefined && isDir(entry)) current = entry;
        else {
          const created: VirtualFsDir = {};
          current[seg] = created;
          current = created;
        }
      }
      const leaf = segments[segments.length - 1];
      if (leaf) current[leaf] = content;
    },
    removeExternal(rel: string): void {
      const found = walkTo(rel);
      if (found) delete found.parent[found.name];
    },
    readRaw(rel: string): string | Uint8Array | undefined {
      const found = walkTo(rel);
      if (!found) return undefined;
      const entry = found.parent[found.name];
      if (entry === undefined || isDir(entry)) return undefined;
      return entry;
    },
    listFiles(): string[] {
      const out: string[] = [];
      const walk = (dir: VirtualFsDir, prefix: string): void => {
        for (const [name, entry] of Object.entries(dir)) {
          const rel = prefix ? `${prefix}/${name}` : name;
          if (isDir(entry)) walk(entry, rel);
          else out.push(rel);
        }
      };
      walk(tree, '');
      return out.sort();
    },
  };

  const rootHandle = buildDir(rootName, tree, '') as VirtualFsRoot;
  (rootHandle as { controls: VirtualFsControls }).controls = controls;
  return rootHandle;
}

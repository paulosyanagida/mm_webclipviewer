/**
 * Deterministic in-memory File System Access handle tree for Vitest (REQ-DUAL-03c).
 * Implements the structural `FsDirectoryHandleLite`/`FsFileHandleLite` surface consumed by
 * `FsWorkspaceBackend`, so tests never touch the real `~/Webclip` folder.
 */

export type VirtualFsEntry = string | Uint8Array | VirtualFsDir;
export interface VirtualFsDir {
  [name: string]: VirtualFsEntry;
}

interface VirtualFileHandle {
  readonly name: string;
  getFile(): Promise<File>;
}

interface VirtualDirectoryHandle {
  readonly name: string;
  getDirectoryHandle(name: string): Promise<VirtualDirectoryHandle>;
  getFileHandle(name: string): Promise<VirtualFileHandle>;
}

function isDir(entry: VirtualFsEntry): entry is VirtualFsDir {
  return typeof entry === 'object' && !(entry instanceof Uint8Array);
}

function fileContent(entry: string | Uint8Array): BlobPart {
  return entry instanceof Uint8Array ? (entry.slice().buffer as ArrayBuffer) : entry;
}

export function createVirtualFsRoot(
  tree: VirtualFsDir,
  rootName = 'TestWorkspace',
): VirtualDirectoryHandle {
  function buildDir(name: string, dir: VirtualFsDir): VirtualDirectoryHandle {
    return {
      name,
      getDirectoryHandle(childName: string): Promise<VirtualDirectoryHandle> {
        const entry = dir[childName];
        if (entry !== undefined && isDir(entry)) {
          return Promise.resolve(buildDir(childName, entry));
        }
        const err = new Error(`The directory '${childName}' was not found`) as Error & {
          code?: number;
        };
        err.name = 'NotFoundError';
        return Promise.reject(err);
      },
      getFileHandle(childName: string): Promise<VirtualFileHandle> {
        const entry = dir[childName];
        if (entry !== undefined && !isDir(entry)) {
          return Promise.resolve({
            name: childName,
            getFile: () =>
              Promise.resolve(
                new File([fileContent(entry)], childName, {
                  type: childName.endsWith('.png') ? 'image/png' : 'text/plain',
                }),
              ),
          });
        }
        const err = new Error(`The file '${childName}' was not found`) as Error & { code?: number };
        err.name = 'NotFoundError';
        return Promise.reject(err);
      },
    };
  }
  return buildDir(rootName, tree);
}

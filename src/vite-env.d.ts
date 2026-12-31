/// <reference types="vite/client" />

declare const __APP_RUNTIME_MODE__: 'desktop' | 'singlehtml';

interface Window {
  __WEBCLIP_SNAPSHOT__?: import('./core/types/clip').PortableSnapshot;
  /**
   * File System Access API (Chromium-only, REQ-DUAL-03c). Declared loosely because the
   * backend consumes handles through the structural `FsDirectoryHandleLite` abstraction;
   * the picker itself must always be invoked with `window` as receiver.
   */
  showDirectoryPicker?: (options?: {
    mode?: 'read' | 'readwrite';
    id?: string;
  }) => Promise<import('./adapters/fs/fsTypes').FsDirectoryHandleLite>;
}

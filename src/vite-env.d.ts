/// <reference types="vite/client" />

declare const __APP_RUNTIME_MODE__: 'desktop' | 'singlehtml';

interface Window {
  __WEBCLIP_SNAPSHOT__?: import('./core/types/clip').PortableSnapshot;
}

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

export default defineConfig(({ mode }) => {
  const isSingleHtml = mode === 'singlehtml';

  return {
    base: isSingleHtml ? './' : '/',
    plugins: [react(), ...(isSingleHtml ? [viteSingleFile()] : [])],
    define: {
      __APP_RUNTIME_MODE__: JSON.stringify(isSingleHtml ? 'singlehtml' : 'desktop'),
    },
    build: {
      outDir: isSingleHtml ? 'dist-singlehtml' : 'dist',
      emptyOutDir: true,
      target: 'es2022',
      assetsInlineLimit: isSingleHtml ? 100_000_000 : 4096,
      cssCodeSplit: !isSingleHtml,
      sourcemap: !isSingleHtml,
    },
    server: {
      port: 1420,
      strictPort: true,
    },
  };
});

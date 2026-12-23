import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/app.css';
import { App } from './ui/App';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

if (
  import.meta.env.DEV &&
  new URLSearchParams(window.location.search).get('webclipAcceptance') === 'ui'
) {
  void import('./adapters/tauri/mainAppAcceptanceProbe').then((mod) =>
    mod.runMainAppAcceptanceProbe(),
  );
}

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

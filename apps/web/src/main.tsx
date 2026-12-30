import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import '@fontsource-variable/inter';
import '@fontsource-variable/source-serif-4';
import '@fontsource-variable/source-serif-4/wght-italic.css';
import { App } from './App';
import './styles.css';
import './touch.css';

// Keep Excalidraw's fonts/assets local (offline, no CDN fallback). Must be set before the
// whiteboard module is first imported.
window.EXCALIDRAW_ASSET_PATH = '/vendor/excalidraw/';

const container = document.getElementById('root');
if (!container) throw new Error('Root element not found');

createRoot(container).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);

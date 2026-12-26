import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { App } from './ui/App';
import {
  createShippingBindings,
  type DownloadTransport,
  type ShippingBindings,
} from './ui/backend/download-client';
import { createHandoffClient, type HandoffSource } from './ui/backend/handoff-client';
import { createMediaToolsClient, type MediaToolsClient } from './ui/backend/media-tools-client';
import { I18nProvider, detectInitialLocale } from './ui/i18n';
import { APP_NAME } from './ui/strings';
import { validateAddDownloadUrl } from './ui/windows/add-download-model';
import { createCreateDownloadBridge } from './ui/windows/create-download-bridge';
import { createProbeBridge } from './ui/windows/probe-bridge';
import './ui/styles/shell.css';

const container = document.getElementById('root');
if (!container) {
  throw new Error('VelocityDM root element is missing');
}

// index.html is outside src/ and still says "Wave 0", so set the title at runtime.
document.title = APP_NAME;

// Vietnamese if navigator.language is vi/vi-*, otherwise English. Set <html lang>
// before the first render so assistive tech gets the right language at once.
const initialLocale = detectInitialLocale();
document.documentElement.lang = initialLocale;

// The real engine binding, built once for the life of the page (outside React,
// so StrictMode's double effects share one client). Building calls nothing:
// App's effect retains the client, which then registers the download://tick
// and download://state-changed listeners before loading list_downloads.
// In a plain browser (vite preview without the Tauri WebView) there is no
// engine to talk to, so the shell stays inert and shows "not connected".
const transport: DownloadTransport | null = isTauri()
  ? {
      invoke: (command, args) => invoke<unknown>(command, args),
      listen: (event, handler) => listen<unknown>(event, handler),
    }
  : null;
const bindings: ShippingBindings | null =
  transport === null ? null : createShippingBindings(transport, { createProbeBridge, createCreateDownloadBridge });

// Media tools (versions + verified yt-dlp update) on the same transport.
// Building calls nothing; the update command runs only from the panel's
// explicit button.
const mediaTools: MediaToolsClient | undefined = transport === null ? undefined : createMediaToolsClient(transport);

// Browser hand-offs (Native Messaging) on the same transport. Building calls
// nothing; App's effect registers the bridge://open-add-dialog listener and
// only then reports this view ready. URLs are re-checked with the dialog's
// own validator, so a hand-off is shown exactly as it will be requested.
// A browser-authorized hand-off (QA-02) checks and adds through
// `bindings.forHandoff(requestId)`, which only adds that ID to the same
// commands; the browser's cookies stay in the desktop's memory.
const handoff: HandoffSource | undefined =
  transport === null ? undefined : createHandoffClient(transport, validateAddDownloadUrl);

createRoot(container).render(
  <StrictMode>
    <I18nProvider initialLocale={initialLocale}>
      {bindings === null ? (
        <App />
      ) : (
        <App
          onProbe={bindings.onProbe}
          createDraft={bindings.createDraft}
          downloads={bindings.client}
          mediaTools={mediaTools}
          handoff={handoff}
          handoffBindings={bindings.forHandoff}
        />
      )}
    </I18nProvider>
  </StrictMode>,
);

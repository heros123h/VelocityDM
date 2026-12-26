import { fixtureInput } from './baseline-config.mjs';

const button = document.getElementById('invoke-baseline');
const result = document.getElementById('baseline-result');
const unavailable = 'BASELINE_UNAVAILABLE';

function isLoopbackHttpUrl(value) {
  if (typeof value !== 'string' || !/^http:\/\/127\.0\.0\.1:[0-9]+\//.test(value)) {
    return false;
  }

  try {
    const url = new URL(value);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' &&
      !url.username && !url.password;
  } catch {
    return false;
  }
}

if (button && result) {
  button.addEventListener('click', async () => {
    result.textContent = unavailable;

    const core = window.__TAURI__?.core;
    if (typeof core?.invoke !== 'function' || !isLoopbackHttpUrl(fixtureInput?.url)) {
      return;
    }

    try {
      await core.invoke('create_download', { input: fixtureInput });
    } catch (error) {
      if (error === 'Unimplemented') {
        result.textContent = 'BASELINE_WRY_UNIMPLEMENTED';
      }
    }
  }, { once: true });
}

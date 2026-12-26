/**
 * VelocityDM v1.0 Integrated Product Runtime Acceptance — Isolated Chromium
 * & Pure-Node Chrome DevTools Protocol (CDP) Driver.
 *
 * Zero external npm dependencies:
 * - Implements a minimal RFC 6455 loopback WebSocket client over `node:net`.
 * - Launches real installed Chromium strictly with a unique temporary
 *   `--user-data-dir` (refusing any personal profile tree) and the actual built
 *   WXT MV3 extension via `--load-extension`.
 * - Discovers the actual loaded Chromium extension ID (`^[a-p]{32}$`).
 * - Drives the real extension popup (`popup.html`) to toggle opt-in and read
 *   live Native Messaging host connection status.
 * - Pierces the extension's closed Shadow DOM Floating Video Panel cleanly via
 *   CDP `Accessibility.getFullAXTree` + `DOM.getBoxModel` + `Input.dispatchMouseEvent`
 *   so QA-03 clicks the real shipping extension button with zero extension edits.
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { assertIsolatedProfileDir } from './acceptance-common.mjs';

const CHROMIUM_ID_RE = /^[a-p]{32}$/;

function httpGetJson(urlStr, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(body));
          } catch (err) {
            reject(new Error(`Invalid JSON from ${urlStr}: ${err.message}`));
          }
        } else {
          reject(new Error(`HTTP ${res.statusCode} from ${urlStr}: ${body.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error(`Timeout fetching ${urlStr}`));
    });
  });
}

function encodeClientFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
  const len = payload.length;
  let headerLen = 2 + 4; // fin+opcode, mask+len, 4-byte masking key
  if (len >= 126 && len < 65536) {
    headerLen += 2;
  } else if (len >= 65536) {
    headerLen += 8;
  }

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);

  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  const mask = crypto.randomBytes(4);
  mask.copy(frame, offset);
  offset += 4;

  for (let i = 0; i < len; i += 1) {
    frame[offset + i] = payload[i] ^ mask[i & 3];
  }
  return frame;
}

/**
 * Minimal RFC 6455 WebSocket client over loopback TCP for Chrome DevTools Protocol.
 */
export function connectLoopbackWebSocket(wsUrl, timeoutMs = 10_000) {
  const parsed = new URL(wsUrl);
  if (parsed.protocol !== 'ws:') {
    return Promise.reject(new Error(`Expected ws:// URL, got ${wsUrl}`));
  }
  const host = parsed.hostname;
  const port = Number(parsed.port || 80);
  const resourcePath = `${parsed.pathname}${parsed.search}`;

  return new Promise((resolve, reject) => {
    const emitter = new EventEmitter();
    const socket = net.createConnection({ host, port });
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    let handshakeDone = false;
    let buffer = Buffer.alloc(0);
    let fragChunks = [];
    let closed = false;

    const timer = setTimeout(() => {
      if (!handshakeDone) {
        socket.destroy();
        reject(new Error(`WebSocket handshake timeout for ${wsUrl}`));
      }
    }, timeoutMs);

    const api = {
      on: emitter.on.bind(emitter),
      off: emitter.off.bind(emitter),
      sendText(text) {
        if (closed) {
          throw new Error('Cannot send on closed WebSocket.');
        }
        socket.write(encodeClientFrame(0x1, Buffer.from(String(text), 'utf8')));
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
        } catch {
          // ignore
        }
        socket.end();
      },
    };

    const drainFrames = () => {
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(Number.MAX_SAFE_INTEGER)) {
            socket.destroy();
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + payloadLen) {
          return;
        }

        let payload = buffer.subarray(offset + maskLen, offset + maskLen + payloadLen);
        if (masked) {
          const maskKey = buffer.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i += 1) {
            unmasked[i] = payload[i] ^ maskKey[i & 3];
          }
          payload = unmasked;
        } else {
          payload = Buffer.from(payload);
        }

        buffer = buffer.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x8) {
          closed = true;
          socket.end();
          emitter.emit('close');
          return;
        }
        if (opcode === 0x9) {
          // Ping -> Pong
          try {
            socket.write(encodeClientFrame(0xa, payload));
          } catch {
            // ignore
          }
          continue;
        }
        if (opcode === 0xa) {
          continue;
        }
        if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
          fragChunks.push(payload);
          if (fin) {
            const full = Buffer.concat(fragChunks);
            fragChunks = [];
            emitter.emit('message', full.toString('utf8'));
          }
        }
      }
    };

    socket.on('connect', () => {
      const headers = [
        `GET ${resourcePath} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '\r\n',
      ].join('\r\n');
      socket.write(headers);
    });

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!handshakeDone) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) {
          return;
        }
        const headerText = buffer.subarray(0, headerEnd).toString('latin1');
        buffer = buffer.subarray(headerEnd + 4);
        const acceptMatch = /sec-websocket-accept:\s*([^\r\n]+)/i.exec(headerText);
        if (!/^HTTP\/1\.1\s+101\b/i.test(headerText) || !acceptMatch || acceptMatch[1].trim() !== expectedAccept) {
          clearTimeout(timer);
          socket.destroy();
          reject(new Error(`WebSocket upgrade failed for ${wsUrl}: ${headerText.split('\r\n')[0]}`));
          return;
        }
        handshakeDone = true;
        clearTimeout(timer);
        resolve(api);
      }
      drainFrames();
    });

    socket.on('error', (err) => {
      clearTimeout(timer);
      if (!handshakeDone) {
        reject(err);
      } else {
        emitter.emit('error', err);
      }
    });

    socket.on('close', () => {
      closed = true;
      emitter.emit('close');
    });
  });
}

export class CdpClient {
  constructor(ws) {
    this._ws = ws;
    this._nextId = 1;
    this._pending = new Map();
    this._emitter = new EventEmitter();

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const entry = this._pending.get(msg.id);
        if (entry) {
          this._pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(`CDP ${entry.method} error (${msg.error.code}): ${msg.error.message}`));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
      } else if (typeof msg.method === 'string') {
        this._emitter.emit(msg.method, msg.params ?? {}, msg.sessionId ?? null);
      }
    });

    ws.on('close', () => {
      for (const [, entry] of this._pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`CDP WebSocket closed while waiting for ${entry.method}`));
      }
      this._pending.clear();
    });
  }

  send(method, params = {}, options = {}) {
    const { sessionId = undefined, timeoutMs = 20_000 } = options;
    const id = this._nextId;
    this._nextId += 1;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`CDP timeout after ${timeoutMs}ms for ${method}`));
      }, timeoutMs);

      this._pending.set(id, { method, resolve, reject, timer });
      const payload = { id, method, params };
      if (sessionId) {
        payload.sessionId = sessionId;
      }
      try {
        this._ws.sendText(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  on(eventName, handler) {
    this._emitter.on(eventName, handler);
  }

  off(eventName, handler) {
    this._emitter.off(eventName, handler);
  }

  waitForEvent(eventName, predicate = () => true, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._emitter.off(eventName, onEvent);
        reject(new Error(`Timed out waiting for CDP event ${eventName} (${timeoutMs}ms)`));
      }, timeoutMs);

      const onEvent = (params, sessionId) => {
        try {
          if (predicate(params, sessionId)) {
            clearTimeout(timer);
            this._emitter.off(eventName, onEvent);
            resolve({ params, sessionId });
          }
        } catch {
          // ignore predicate error
        }
      };

      this._emitter.on(eventName, onEvent);
    });
  }

  close() {
    this._ws.close();
  }
}

function allocateEphemeralLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Launches real installed Chromium in a strictly isolated temporary profile
 * with the actual built WXT MV3 extension loaded and CDP attached.
 */
export async function launchIsolatedChromium({
  chromiumExe,
  extensionDir,
  userDataDir,
  downloadDir,
  extraArgs = [],
  startupTimeoutMs = 20_000,
}) {
  const safeProfileDir = assertIsolatedProfileDir(userDataDir, 'Chromium isolated --user-data-dir');
  const safeDownloadDir = path.resolve(downloadDir);
  const safeExtDir = path.resolve(extensionDir);

  fs.mkdirSync(safeProfileDir, { recursive: true });
  fs.mkdirSync(safeDownloadDir, { recursive: true });

  // Pre-seed Preferences for the isolated profile's download dir only (never touches personal profile).
  const defaultProfileSubdir = path.join(safeProfileDir, 'Default');
  fs.mkdirSync(defaultProfileSubdir, { recursive: true });
  const prefsPath = path.join(defaultProfileSubdir, 'Preferences');
  if (!fs.existsSync(prefsPath)) {
    fs.writeFileSync(
      prefsPath,
      JSON.stringify(
        {
          download: {
            default_directory: safeDownloadDir,
            prompt_for_download: false,
            directory_upgrade: true,
          },
          savefile: {
            default_directory: safeDownloadDir,
          },
          safebrowsing: {
            enabled: true,
          },
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  const debugPort = await allocateEphemeralLoopbackPort();
  const launchArgs = [
    `--user-data-dir=${safeProfileDir}`,
    `--remote-debugging-port=${debugPort}`,
    '--remote-debugging-address=127.0.0.1',
    `--disable-extensions-except=${safeExtDir}`,
    `--load-extension=${safeExtDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-background-networking',
    '--disable-sync',
    '--metrics-recording-only',
    '--window-size=1280,840',
    ...extraArgs,
    'about:blank',
  ];

  const proc = spawn(chromiumExe, launchArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });

  const stderrChunks = [];
  proc.stderr?.on('data', (d) => {
    if (stderrChunks.length < 40) {
      stderrChunks.push(d.toString('utf8'));
    }
  });

  const versionUrl = `http://127.0.0.1:${debugPort}/json/version`;
  const deadline = Date.now() + startupTimeoutMs;
  let versionInfo = null;

  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `Isolated Chromium exited early with code ${proc.exitCode}: ${stderrChunks.join('').slice(0, 500)}`,
      );
    }
    try {
      versionInfo = await httpGetJson(versionUrl, 1_500);
      if (versionInfo?.webSocketDebuggerUrl) {
        break;
      }
    } catch {
      await sleep(250);
    }
  }

  if (!versionInfo?.webSocketDebuggerUrl) {
    try {
      proc.kill();
    } catch {
      // ignore
    }
    throw new Error(`Timed out waiting for isolated Chromium CDP endpoint on port ${debugPort}.`);
  }

  const ws = await connectLoopbackWebSocket(versionInfo.webSocketDebuggerUrl);
  const browserCdp = new CdpClient(ws);

  // Observe CDP download lifecycle events using behavior:'default' so Chromium/Edge
  // preserves default download handling & security checks (SafeBrowsing/SmartScreen)
  // while exposing real-time downloadWillBegin / downloadProgress telemetry.
  const cdpDownloads = new Map();
  let cdpDownloadEventsEnabled = false;
  browserCdp.on('Browser.downloadWillBegin', (params) => {
    const guid = typeof params?.guid === 'string' ? params.guid : null;
    if (!guid) return;
    const nowMs = Date.now();
    const existing = cdpDownloads.get(guid);
    cdpDownloads.set(guid, {
      guid,
      url: typeof params.url === 'string' ? params.url : (existing?.url ?? null),
      suggestedFilename:
        typeof params.suggestedFilename === 'string'
          ? params.suggestedFilename
          : (existing?.suggestedFilename ?? null),
      frameId: typeof params.frameId === 'string' ? params.frameId : (existing?.frameId ?? null),
      willBeginEpochMs: existing?.willBeginEpochMs ?? nowMs,
      lastProgressEpochMs: existing?.lastProgressEpochMs ?? null,
      completedEpochMs: existing?.completedEpochMs ?? null,
      canceledEpochMs: existing?.canceledEpochMs ?? null,
      state: existing?.state ?? 'willBegin',
      totalBytes: existing?.totalBytes ?? null,
      receivedBytes: existing?.receivedBytes ?? 0,
      filePath: existing?.filePath ?? null,
      progressEvents: existing?.progressEvents ?? 0,
    });
  });
  browserCdp.on('Browser.downloadProgress', (params) => {
    const guid = typeof params?.guid === 'string' ? params.guid : null;
    if (!guid) return;
    const nowMs = Date.now();
    const existing = cdpDownloads.get(guid) ?? {
      guid,
      url: null,
      suggestedFilename: null,
      frameId: null,
      willBeginEpochMs: null,
      lastProgressEpochMs: null,
      completedEpochMs: null,
      canceledEpochMs: null,
      state: 'inProgress',
      totalBytes: null,
      receivedBytes: 0,
      filePath: null,
      progressEvents: 0,
    };
    const nextState = typeof params.state === 'string' ? params.state : existing.state;
    const nextFilePath =
      typeof params.filePath === 'string' && params.filePath.length > 0
        ? params.filePath
        : existing.filePath;
    cdpDownloads.set(guid, {
      ...existing,
      lastProgressEpochMs: nowMs,
      state: nextState,
      totalBytes:
        typeof params.totalBytes === 'number' && Number.isFinite(params.totalBytes)
          ? params.totalBytes
          : existing.totalBytes,
      receivedBytes:
        typeof params.receivedBytes === 'number' && Number.isFinite(params.receivedBytes)
          ? params.receivedBytes
          : existing.receivedBytes,
      filePath: nextFilePath,
      progressEvents: existing.progressEvents + 1,
      completedEpochMs:
        nextState === 'completed' && existing.completedEpochMs === null
          ? nowMs
          : existing.completedEpochMs,
      canceledEpochMs:
        nextState === 'canceled' && existing.canceledEpochMs === null
          ? nowMs
          : existing.canceledEpochMs,
    });
  });
  try {
    await browserCdp.send('Browser.setDownloadBehavior', {
      behavior: 'default',
      eventsEnabled: true,
    });
    cdpDownloadEventsEnabled = true;
  } catch {
    cdpDownloadEventsEnabled = false;
  }

  // Edge can expose bundled extension targets before the unpacked extension.
  // Identify the QA extension by its exact installed path in this isolated profile.
  let extensionId = null;
  const extDeadline = Date.now() + 10_000;
  const canonical = (p) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  const expected = canonical(safeExtDir);
  while (Date.now() < extDeadline && !extensionId) {
    const ids = new Set();
    for (const name of ['Secure Preferences', 'Preferences']) {
      let settings;
      try {
        settings = JSON.parse(fs.readFileSync(path.join(defaultProfileSubdir, name), 'utf8')).extensions?.settings;
      } catch (error) {
        if (error?.code === 'ENOENT' || error instanceof SyntaxError) continue;
        throw error;
      }
      for (const [id, entry] of Object.entries(settings ?? {})) {
        if (CHROMIUM_ID_RE.test(id) && typeof entry?.path === 'string' &&
            path.isAbsolute(entry.path) && canonical(entry.path) === expected) ids.add(id);
      }
    }
    if (ids.size === 1) extensionId = ids.values().next().value;
    if (!extensionId) await sleep(250);
  }

  return {
    pid: proc.pid,
    process: proc,
    debugPort,
    userDataDir: safeProfileDir,
    downloadDir: safeDownloadDir,
    browserVersion: versionInfo.Browser ?? null,
    extensionId,
    cdp: browserCdp,
    cdpDownloadEventsEnabled,
    getCdpDownloadsSnapshot() {
      return Array.from(cdpDownloads.values(), (entry) => ({ ...entry }));
    },
    async openPage(url) {
      const { targetId } = await browserCdp.send('Target.createTarget', { url });
      const { sessionId } = await browserCdp.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      await browserCdp.send('Page.enable', {}, { sessionId });
      await browserCdp.send('Runtime.enable', {}, { sessionId });
      await browserCdp.send('DOM.enable', {}, { sessionId });
      await browserCdp.send('Accessibility.enable', {}, { sessionId });
      return {
        targetId,
        sessionId,
        send: (method, params = {}, timeoutMs = 20_000) =>
          browserCdp.send(method, params, { sessionId, timeoutMs }),
        async evaluate(expression, awaitPromise = true) {
          const res = await browserCdp.send(
            'Runtime.evaluate',
            {
              expression,
              awaitPromise,
              returnByValue: true,
              userGesture: true,
            },
            { sessionId },
          );
          if (res.exceptionDetails) {
            throw new Error(
              `Page evaluate error: ${res.exceptionDetails.text ?? res.exceptionDetails.exception?.description ?? 'unknown'}`,
            );
          }
          return res.result?.value;
        },
        async navigate(nextUrl, waitMs = 15_000) {
          const loaded = browserCdp.waitForEvent(
            'Page.loadEventFired',
            (_p, sid) => sid === sessionId,
            waitMs,
          );
          await browserCdp.send('Page.navigate', { url: nextUrl }, { sessionId });
          await loaded;
        },
        async close() {
          try {
            await browserCdp.send('Target.closeTarget', { targetId });
          } catch {
            // ignore
          }
        },
      };
    },
    async close() {
      try {
        await browserCdp.send('Browser.close', {}, { timeoutMs: 5_000 });
      } catch {
        // ignore
      }
      browserCdp.close();
      await sleep(400);
      if (proc.exitCode === null) {
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }
    },
  };
}

/**
 * Opens the actual extension `popup.html` inside the isolated Chromium instance,
 * toggles opt-in via the real checkbox UI (when `enableOptIn` is true), and
 * returns live Native Messaging connection status and opt-in confirmation.
 */
export async function inspectAndOptInExtensionPopup(
  browserHandle,
  { enableOptIn = true, cookieSessionCheckUrl = undefined } = {},
) {
  if (!browserHandle.extensionId) {
    throw new Error('Cannot inspect extension popup: extensionId was not discovered.');
  }

  const popupUrl = `chrome-extension://${browserHandle.extensionId}/popup.html`;
  const page = await browserHandle.openPage(popupUrl);
  try {
    // Wait until popup finishes initial status + storage hydration
    const deadline = Date.now() + 10_000;
    let state = null;
    while (Date.now() < deadline) {
      state = await page.evaluate(`(() => {
        const heading = document.getElementById('status-heading')?.textContent?.trim() ?? '';
        const detail = document.getElementById('status-detail')?.textContent?.trim() ?? '';
        const cb = document.getElementById('opt-in-checkbox');
        const optStatus = document.getElementById('opt-in-status')?.textContent?.trim() ?? '';
        const ready = cb && !cb.disabled && heading !== 'Checking desktop…';
        return {
          ready,
          heading,
          detail,
          optInChecked: Boolean(cb && cb.checked),
          optInDisabled: Boolean(!cb || cb.disabled),
          optInStatus: optStatus,
        };
      })()`);
      if (state?.ready) {
        break;
      }
      await sleep(150);
    }

    if (!state?.ready) {
      throw new Error(`Extension popup did not hydrate in time: ${JSON.stringify(state)}`);
    }

    if (enableOptIn && !state.optInChecked) {
      await page.evaluate(`(() => {
        const cb = document.getElementById('opt-in-checkbox');
        if (!cb) throw new Error('opt-in-checkbox not found');
        cb.click();
      })()`);
      const optDeadline = Date.now() + 5_000;
      while (Date.now() < optDeadline) {
        state = await page.evaluate(`(() => {
          const heading = document.getElementById('status-heading')?.textContent?.trim() ?? '';
          const detail = document.getElementById('status-detail')?.textContent?.trim() ?? '';
          const cb = document.getElementById('opt-in-checkbox');
          const optStatus = document.getElementById('opt-in-status')?.textContent?.trim() ?? '';
          return {
            heading,
            detail,
            optInChecked: Boolean(cb && cb.checked),
            optInStatus: optStatus,
          };
        })()`);
        if (state.optInChecked && /opt-in is on/i.test(state.optInStatus)) {
          break;
        }
        await sleep(100);
      }
    }

    const storageSnapshot = await page.evaluate(`(async () => {
      const api = globalThis.chrome ?? globalThis.browser;
      const stored = await api.storage.local.get('velocitydm.optIn');
      return { optInStored: stored?.['velocitydm.optIn'] === true };
    })()`);

    // Optional non-sensitive cookie session check: returns ONLY boolean presence
    // and count — NEVER cookie names, values, domains, paths, or URLs.
    let cookieSessionPresent = null;
    let cookieSessionCount = null;
    if (typeof cookieSessionCheckUrl === 'string' && cookieSessionCheckUrl.length > 0) {
      const cookieMeta = await page.evaluate(`(async () => {
        const api = globalThis.chrome ?? globalThis.browser;
        if (!api?.cookies?.getAll) {
          return { supported: false, count: null };
        }
        try {
          const list = await api.cookies.getAll({ url: ${JSON.stringify(cookieSessionCheckUrl)} });
          return { supported: true, count: Array.isArray(list) ? list.length : 0 };
        } catch {
          return { supported: false, count: null };
        }
      })()`);
      if (cookieMeta?.supported === true && typeof cookieMeta.count === 'number') {
        cookieSessionCount = cookieMeta.count;
        cookieSessionPresent = cookieMeta.count > 0;
      }
    }

    return {
      extensionId: browserHandle.extensionId,
      connected: /^connected\b/i.test(state.heading),
      offline: /offline/i.test(state.heading),
      heading: state.heading,
      detail: state.detail,
      optInChecked: state.optInChecked,
      optInStatus: state.optInStatus,
      optInStored: Boolean(storageSnapshot?.optInStored),
      ...(cookieSessionPresent !== null
        ? { cookieSessionPresent, cookieSessionCount }
        : {}),
    };
  } finally {
    await page.close();
  }
}

/**
 * Queries Chrome's `chrome.downloads.search({})` from the extension's own page
 * context so QA-02 can independently verify browser download state (cancelled vs complete).
 */
export async function queryBrowserDownloadsViaExtension(browserHandle, urlFilter = undefined) {
  const popupUrl = `chrome-extension://${browserHandle.extensionId}/popup.html`;
  const page = await browserHandle.openPage(popupUrl);
  try {
    const items = await page.evaluate(`(async () => {
      const api = globalThis.chrome ?? globalThis.browser;
      const list = await new Promise((resolve) => api.downloads.search({}, resolve));
      return (list || []).map((d) => ({
        id: d.id,
        url: d.url,
        finalUrl: d.finalUrl,
        filename: d.filename,
        state: d.state,
        error: d.error ?? null,
        danger: d.danger ?? null,
        exists: typeof d.exists === 'boolean' ? d.exists : null,
        mime: d.mime ?? null,
        byExtensionId: d.byExtensionId ?? null,
        totalBytes: d.totalBytes,
        bytesReceived: d.bytesReceived,
        startTime: d.startTime,
        endTime: d.endTime ?? null,
      }));
    })()`);
    if (typeof urlFilter === 'string' && urlFilter.length > 0) {
      return items.filter((d) => d.url === urlFilter || d.finalUrl === urlFilter);
    }
    return items;
  } finally {
    await page.close();
  }
}

/**
 * Brings the target fixture page to the foreground, locates the unique visible
 * same-origin fixture anchor, verifies unobscured hit-testing, and clicks it
 * using trusted Chromium CDP mouse input (`Input.dispatchMouseEvent`).
 *
 * Never falls back to programmatic `link.click()` or API/fetch download triggers.
 */
export async function clickVisibleLinkWithTrustedMouse(pageHandle, options = {}) {
  const {
    expectedOrigin,
    expectedFileName,
    exactHref = null,
    timeoutMs = 10_000,
  } = options;

  const bringToFrontEpochMs = Date.now();
  await pageHandle.send('Page.bringToFront');

  const deadline = Date.now() + timeoutMs;
  let located = null;
  let lastReason = 'fixture_link_not_found';

  while (Date.now() < deadline) {
    located = await pageHandle.evaluate(`(async () => {
      const expectedOrigin = ${JSON.stringify(expectedOrigin ?? null)};
      const expectedName = ${JSON.stringify(expectedFileName ?? null)};
      const exactHref = ${JSON.stringify(exactHref ?? null)};
      if (!document.body || document.readyState === 'loading') {
        return { found: false, reason: 'document_loading' };
      }
      if (expectedOrigin && location.origin !== expectedOrigin) {
        return { found: false, reason: 'origin_mismatch' };
      }
      const links = [...document.querySelectorAll('a[href]')].filter((a) => {
        if (exactHref) {
          return a.href === exactHref;
        }
        try {
          const parsed = new URL(a.href);
          return (!expectedOrigin || parsed.origin === expectedOrigin) &&
            (!expectedName || parsed.pathname.split('/').at(-1) === expectedName);
        } catch {
          return false;
        }
      });
      if (links.length === 0) {
        return { found: false, reason: 'link_not_found' };
      }
      if (links.length > 1) {
        return { found: false, reason: 'ambiguous_link_count', count: links.length };
      }
      const link = links[0];
      const style = window.getComputedStyle(link);
      if (
        !style ||
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        Number(style.opacity || '1') <= 0
      ) {
        return { found: false, reason: 'link_not_visible' };
      }
      link.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rect = link.getBoundingClientRect();
      if (!(rect.width > 0 && rect.height > 0)) {
        return { found: false, reason: 'link_empty_rect' };
      }
      const cx = Math.round(rect.left + rect.width / 2);
      const cy = Math.round(rect.top + rect.height / 2);
      if (cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight) {
        return { found: false, reason: 'link_outside_viewport' };
      }
      const hitEl = document.elementFromPoint(cx, cy);
      const hitTargetVerified = Boolean(hitEl && (hitEl === link || link.contains(hitEl)));
      if (!hitTargetVerified) {
        return { found: false, reason: 'link_obscured_at_click_point' };
      }
      window.__vdmLastTrustedClick = null;
      link.addEventListener(
        'click',
        (ev) => {
          window.__vdmLastTrustedClick = {
            ts: Date.now(),
            isTrusted: Boolean(ev.isTrusted),
          };
        },
        { capture: true, once: true },
      );
      return {
        found: true,
        href: link.href,
        x: cx,
        y: cy,
        hitTargetVerified: true,
      };
    })()`);
    if (located?.found === true) {
      break;
    }
    lastReason = located?.reason ?? 'fixture_link_not_found';
    await sleep(125);
  }

  if (!located?.found) {
    return {
      clicked: false,
      href: null,
      isTrustedClick: false,
      hitTargetVerified: false,
      clickEpochMs: null,
      coordinates: null,
      reason: lastReason,
      timings: {
        bringToFrontEpochMs,
        linkLocatedEpochMs: null,
        clickDispatchStartEpochMs: null,
        mousePressedEpochMs: null,
        mouseReleasedEpochMs: null,
        domClickEpochMs: null,
        clickDispatchEndEpochMs: null,
      },
    };
  }

  const linkLocatedEpochMs = Date.now();
  const cx = located.x;
  const cy = located.y;

  const clickDispatchStartEpochMs = Date.now();
  await pageHandle.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: cx,
    y: cy,
  });
  const mousePressedEpochMs = Date.now();
  await pageHandle.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: cx,
    y: cy,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  const mouseReleasedEpochMs = Date.now();
  await pageHandle.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: cx,
    y: cy,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
  const clickDispatchEndEpochMs = Date.now();

  let domClick = null;
  try {
    domClick = await pageHandle.evaluate(`(() => {
      const rec = window.__vdmLastTrustedClick ?? null;
      try { delete window.__vdmLastTrustedClick; } catch {}
      return rec;
    })()`);
  } catch {
    domClick = null;
  }

  const domClickEpochMs =
    typeof domClick?.ts === 'number' && Number.isFinite(domClick.ts) && domClick.ts > 0
      ? domClick.ts
      : null;
  const isTrustedClick = typeof domClick?.isTrusted === 'boolean' ? domClick.isTrusted : null;
  const clickEpochMs = domClickEpochMs ?? mouseReleasedEpochMs;

  return {
    clicked: true,
    href: located.href,
    isTrustedClick,
    hitTargetVerified: true,
    clickEpochMs,
    coordinates: { x: cx, y: cy },
    reason: null,
    timings: {
      bringToFrontEpochMs,
      linkLocatedEpochMs,
      clickDispatchStartEpochMs,
      mousePressedEpochMs,
      mouseReleasedEpochMs,
      domClickEpochMs,
      clickDispatchEndEpochMs,
    },
  };
}

/**
 * Locates and performs a genuine mouse click on the real extension Floating
 * Video Panel action button inside its closed Shadow DOM using CDP's
 * Accessibility Tree (`Accessibility.getFullAXTree`) + `DOM.getBoxModel` +
 * `Input.dispatchMouseEvent`.
 */
export async function clickClosedShadowVideoPanelAction(pageHandle, options = {}) {
  const {
    panelRegionName = 'VelocityDM Video Panel',
    actionButtonPrefix = 'Download:',
    actionButtonExactSuffix = null,
    timeoutMs = 15_000,
  } = options;

  const deadline = Date.now() + timeoutMs;
  let lastAxSummary = [];

  while (Date.now() < deadline) {
    const axTree = await pageHandle.send('Accessibility.getFullAXTree');
    const nodes = Array.isArray(axTree?.nodes) ? axTree.nodes : [];

    const regionNode = nodes.find(
      (n) =>
        n?.role?.value === 'region' &&
        typeof n?.name?.value === 'string' &&
        n.name.value.toLowerCase().includes(panelRegionName.toLowerCase()),
    );

    const buttonNodes = nodes.filter(
      (n) =>
        n?.role?.value === 'button' &&
        typeof n?.name?.value === 'string' &&
        n.name.value.toLowerCase().includes(actionButtonPrefix.toLowerCase()) &&
        (!actionButtonExactSuffix || n.name.value.endsWith(actionButtonExactSuffix)) &&
        typeof n.backendDOMNodeId === 'number',
    );

    lastAxSummary = buttonNodes.map((b) => ({
      role: b.role?.value,
      name: b.name?.value,
      backendDOMNodeId: b.backendDOMNodeId,
    }));

    if (regionNode && (actionButtonExactSuffix ? buttonNodes.length === 1 : buttonNodes.length > 0)) {
      const targetBtn = buttonNodes[0];
      const box = await pageHandle.send('DOM.getBoxModel', {
        backendNodeId: targetBtn.backendDOMNodeId,
      });
      const quad = box?.model?.border ?? box?.model?.content;
      if (Array.isArray(quad) && quad.length >= 8) {
        const cx = Math.round((quad[0] + quad[2] + quad[4] + quad[6]) / 4);
        const cy = Math.round((quad[1] + quad[3] + quad[5] + quad[7]) / 4);
        const clickEpochMs = Date.now();
        await pageHandle.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: cx,
          y: cy,
        });
        await pageHandle.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: cx,
          y: cy,
          button: 'left',
          clickCount: 1,
        });
        await pageHandle.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: cx,
          y: cy,
          button: 'left',
          clickCount: 1,
        });
        return {
          clicked: true,
          clickEpochMs,
          buttonLabel: targetBtn.name.value,
          panelRegionFound: true,
          coordinates: { x: cx, y: cy },
          availableButtons: lastAxSummary,
        };
      }
    }

    await sleep(250);
  }

  return {
    clicked: false,
    clickEpochMs: null,
    buttonLabel: null,
    panelRegionFound: false,
    coordinates: null,
    availableButtons: lastAxSummary,
  };
}

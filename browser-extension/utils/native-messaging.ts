export const NATIVE_HOST_NAME = 'org.velocitydm.nmh' as const;
export const NATIVE_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_NATIVE_TIMEOUT_MS = 2_500;
export const MAX_APP_VERSION_LENGTH = 64;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

export type NativeMessageType =
  | 'INTERCEPT_DOWNLOAD'
  | 'DOWNLOAD_MEDIA_STREAM'
  | 'DOWNLOAD_SOCIAL_VIDEO'
  | 'PING';

export interface NativeCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
}

export interface NativeMessagePayload {
  readonly url?: string;
  readonly pageUrl?: string;
  readonly pageTitle?: string;
  readonly suggestedFileName?: string;
  readonly mimeType?: string;
  readonly fileSize?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly cookies?: readonly NativeCookie[];
}

export interface NativeMessageRequest {
  readonly protocolVersion: typeof NATIVE_PROTOCOL_VERSION;
  readonly requestId: string;
  readonly type: NativeMessageType;
  readonly payload: NativeMessagePayload;
}

export interface NativeMessageResponse {
  readonly requestId: string;
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly appVersion: string;
}

export type NativeHandoffOutcome =
  | 'accepted'
  | 'rejected'
  | 'timeout'
  | 'disconnected'
  | 'malformed'
  | 'mismatched_request_id'
  | 'invalid_request';

export interface NativeHandoffResult {
  readonly outcome: NativeHandoffOutcome;
  readonly accepted: boolean;
  readonly requestId: string;
  readonly response?: NativeMessageResponse;
}

export interface NativePortListener<TArg> {
  addListener(callback: (arg: TArg) => void): void;
  removeListener?(callback: (arg: TArg) => void): void;
}

export interface NativePortLike {
  readonly onMessage: NativePortListener<unknown>;
  readonly onDisconnect: NativePortListener<unknown>;
  postMessage(message: unknown): void;
  disconnect(): void;
}

export interface NativeRuntimeLike {
  connectNative?(application: string): NativePortLike;
  sendNativeMessage?(
    application: string,
    message: unknown,
  ): Promise<unknown>;
}

function defaultSetTimeout(callback: () => void, ms: number) {
  return globalThis.setTimeout(callback, ms);
}

export type NativeTimerHandle =
  | number
  | ReturnType<typeof defaultSetTimeout>
  | ReturnType<typeof setTimeout>;

function defaultClearTimeout(id: NativeTimerHandle): void {
  globalThis.clearTimeout(id);
}

export interface NativeMessagingClientOptions {
  readonly timeoutMs?: number;
  readonly createRequestId?: () => string;
  readonly setTimeoutFn?: (
    callback: () => void,
    ms: number,
  ) => NativeTimerHandle;
  readonly clearTimeoutFn?: (id: NativeTimerHandle) => void;
}

export interface NativeMessagingClient {
  send(
    type: NativeMessageType,
    payload: NativeMessagePayload,
    options?: { readonly requestId?: string; readonly timeoutMs?: number },
  ): Promise<NativeHandoffResult>;
  ping(options?: { readonly timeoutMs?: number }): Promise<NativeHandoffResult>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function generateRequestId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }

  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }

  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function isHttpOrHttpsUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || CONTROL_CHAR_RE.test(rawUrl)) {
    return false;
  }

  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function buildNativeMessageRequest(
  type: NativeMessageType,
  payload: NativeMessagePayload,
  requestId: string,
): NativeMessageRequest | null {
  if (!isValidUuid(requestId)) {
    return null;
  }

  if (
    type !== 'PING' &&
    type !== 'INTERCEPT_DOWNLOAD' &&
    type !== 'DOWNLOAD_MEDIA_STREAM' &&
    type !== 'DOWNLOAD_SOCIAL_VIDEO'
  ) {
    return null;
  }

  if (!isPlainObject(payload)) {
    return null;
  }

  if (type !== 'PING' && !isHttpOrHttpsUrl(payload.url)) {
    return null;
  }

  const cleanPayload: Record<string, unknown> = {};

  if (payload.url !== undefined) {
    if (!isHttpOrHttpsUrl(payload.url)) {
      return null;
    }
    cleanPayload.url = payload.url;
  }

  if (payload.pageUrl !== undefined && isHttpOrHttpsUrl(payload.pageUrl)) {
    cleanPayload.pageUrl = payload.pageUrl;
  }

  if (
    typeof payload.pageTitle === 'string' &&
    payload.pageTitle.trim().length > 0 &&
    !CONTROL_CHAR_RE.test(payload.pageTitle)
  ) {
    cleanPayload.pageTitle = payload.pageTitle.trim().slice(0, 256);
  }

  if (
    typeof payload.suggestedFileName === 'string' &&
    payload.suggestedFileName.trim().length > 0 &&
    !CONTROL_CHAR_RE.test(payload.suggestedFileName)
  ) {
    cleanPayload.suggestedFileName = payload.suggestedFileName.trim().slice(0, 255);
  }

  if (
    typeof payload.mimeType === 'string' &&
    payload.mimeType.trim().length > 0 &&
    !CONTROL_CHAR_RE.test(payload.mimeType)
  ) {
    cleanPayload.mimeType = payload.mimeType.trim().slice(0, 128);
  }

  if (
    typeof payload.fileSize === 'number' &&
    Number.isSafeInteger(payload.fileSize) &&
    payload.fileSize >= 0
  ) {
    cleanPayload.fileSize = payload.fileSize;
  }

  if (payload.headers !== undefined && isPlainObject(payload.headers)) {
    const cleanHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(payload.headers)) {
      if (
        typeof value === 'string' &&
        key.length > 0 &&
        !CONTROL_CHAR_RE.test(key) &&
        !CONTROL_CHAR_RE.test(value)
      ) {
        cleanHeaders[key] = value;
      }
    }
    if (Object.keys(cleanHeaders).length > 0) {
      cleanPayload.headers = cleanHeaders;
    }
  }

  if (Array.isArray(payload.cookies) && payload.cookies.length > 0) {
    const cleanCookies: NativeCookie[] = [];
    for (const cookie of payload.cookies) {
      if (
        isPlainObject(cookie) &&
        typeof cookie.name === 'string' &&
        cookie.name.length > 0 &&
        typeof cookie.value === 'string' &&
        typeof cookie.domain === 'string' &&
        cookie.domain.length > 0 &&
        typeof cookie.path === 'string' &&
        cookie.path.startsWith('/')
      ) {
        cleanCookies.push({
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path,
        });
      }
    }
    if (cleanCookies.length > 0) {
      cleanPayload.cookies = cleanCookies;
    }
  }

  return {
    protocolVersion: NATIVE_PROTOCOL_VERSION,
    requestId,
    type,
    payload: cleanPayload as NativeMessagePayload,
  };
}

export function validateNativeMessageResponse(
  raw: unknown,
  expectedRequestId: string,
): NativeHandoffResult {
  if (!isPlainObject(raw)) {
    return {
      outcome: 'malformed',
      accepted: false,
      requestId: expectedRequestId,
    };
  }

  const rawRequestId = raw.requestId;
  if (typeof rawRequestId !== 'string' || rawRequestId.length === 0) {
    return {
      outcome: 'malformed',
      accepted: false,
      requestId: expectedRequestId,
    };
  }

  if (rawRequestId !== expectedRequestId) {
    return {
      outcome: 'mismatched_request_id',
      accepted: false,
      requestId: expectedRequestId,
    };
  }

  if (typeof raw.ok !== 'boolean' || typeof raw.accepted !== 'boolean') {
    return {
      outcome: 'malformed',
      accepted: false,
      requestId: expectedRequestId,
    };
  }

  if (
    typeof raw.appVersion !== 'string' ||
    raw.appVersion.trim().length === 0 ||
    raw.appVersion.length > MAX_APP_VERSION_LENGTH ||
    CONTROL_CHAR_RE.test(raw.appVersion)
  ) {
    return {
      outcome: 'malformed',
      accepted: false,
      requestId: expectedRequestId,
    };
  }

  const response: NativeMessageResponse = {
    requestId: rawRequestId,
    ok: raw.ok,
    accepted: raw.accepted,
    appVersion: raw.appVersion.trim(),
  };

  if (response.ok === true && response.accepted === true) {
    return {
      outcome: 'accepted',
      accepted: true,
      requestId: expectedRequestId,
      response,
    };
  }

  return {
    outcome: 'rejected',
    accepted: false,
    requestId: expectedRequestId,
    response,
  };
}

function normalizeTimeoutMs(value: number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.min(Math.floor(value), 30_000);
  }
  return fallback;
}

/**
 * Production MV3 Native Messaging client targeting ONLY `org.velocitydm.nmh`.
 *
 * Security & fail-open invariants:
 * - Never sends to any host other than `NATIVE_HOST_NAME` (`org.velocitydm.nmh`).
 * - Every request carries a required top-level UUID `requestId`.
 * - Only positive responses echoing the exact `requestId`, `ok: true`,
 *   `accepted: true`, and a valid `appVersion` yield `accepted: true`.
 * - Timeout, disconnect, malformed response, mismatched `requestId`, or host
 *   rejection always fail open (`accepted: false`) without throwing.
 * - Never logs or persists request payloads, cookies, or headers.
 */
export function createNativeMessagingClient(
  runtime: NativeRuntimeLike | null | undefined,
  options: NativeMessagingClientOptions = {},
): NativeMessagingClient {
  const defaultTimeoutMs = normalizeTimeoutMs(
    options.timeoutMs,
    DEFAULT_NATIVE_TIMEOUT_MS,
  );
  const createId = options.createRequestId ?? generateRequestId;
  const setTimer: (callback: () => void, ms: number) => NativeTimerHandle =
    options.setTimeoutFn ?? defaultSetTimeout;
  const clearTimer: (id: NativeTimerHandle) => void =
    options.clearTimeoutFn ?? defaultClearTimeout;

  async function sendViaPort(
    connectNative: (application: string) => NativePortLike,
    request: NativeMessageRequest,
    timeoutMs: number,
  ): Promise<NativeHandoffResult> {
    let port: NativePortLike;
    try {
      port = connectNative(NATIVE_HOST_NAME);
    } catch {
      return {
        outcome: 'disconnected',
        accepted: false,
        requestId: request.requestId,
      };
    }

    return new Promise<NativeHandoffResult>((resolve) => {
      let settled = false;
      let timerId: NativeTimerHandle | undefined;

      const clearPendingTimer = (): void => {
        if (timerId !== undefined) {
          const activeTimerId = timerId;
          timerId = undefined;
          try {
            clearTimer(activeTimerId);
          } catch {
            // Ignore timer cleanup errors during teardown.
          }
        }
      };

      const finish = (result: NativeHandoffResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearPendingTimer();

        try {
          port.onMessage.removeListener?.(onMessage);
        } catch {
          // Ignore listener teardown errors on closed ports.
        }
        try {
          port.onDisconnect.removeListener?.(onDisconnect);
        } catch {
          // Ignore listener teardown errors on closed ports.
        }
        try {
          port.disconnect();
        } catch {
          // Ignore disconnect errors on already-closed ports.
        }

        resolve(result);
      };

      const onMessage = (message: unknown): void => {
        finish(validateNativeMessageResponse(message, request.requestId));
      };

      const onDisconnect = (): void => {
        finish({
          outcome: 'disconnected',
          accepted: false,
          requestId: request.requestId,
        });
      };

      try {
        port.onMessage.addListener(onMessage);
        port.onDisconnect.addListener(onDisconnect);
      } catch {
        finish({
          outcome: 'disconnected',
          accepted: false,
          requestId: request.requestId,
        });
        return;
      }

      if (settled) {
        return;
      }

      timerId = setTimer(() => {
        finish({
          outcome: 'timeout',
          accepted: false,
          requestId: request.requestId,
        });
      }, timeoutMs);

      if (settled) {
        clearPendingTimer();
        return;
      }

      try {
        port.postMessage(request);
      } catch {
        finish({
          outcome: 'disconnected',
          accepted: false,
          requestId: request.requestId,
        });
      }
    });
  }

  async function sendViaOneShot(
    sendNativeMessage: (application: string, message: unknown) => Promise<unknown>,
    request: NativeMessageRequest,
    timeoutMs: number,
  ): Promise<NativeHandoffResult> {
    return new Promise<NativeHandoffResult>((resolve) => {
      let settled = false;
      let timerId: NativeTimerHandle | undefined;

      const clearPendingTimer = (): void => {
        if (timerId !== undefined) {
          const activeTimerId = timerId;
          timerId = undefined;
          try {
            clearTimer(activeTimerId);
          } catch {
            // Ignore timer cleanup errors during teardown.
          }
        }
      };

      const finish = (result: NativeHandoffResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearPendingTimer();
        resolve(result);
      };

      timerId = setTimer(() => {
        finish({
          outcome: 'timeout',
          accepted: false,
          requestId: request.requestId,
        });
      }, timeoutMs);

      if (settled) {
        clearPendingTimer();
        return;
      }

      try {
        Promise.resolve(sendNativeMessage(NATIVE_HOST_NAME, request)).then(
          (raw) => {
            finish(validateNativeMessageResponse(raw, request.requestId));
          },
          () => {
            finish({
              outcome: 'disconnected',
              accepted: false,
              requestId: request.requestId,
            });
          },
        );
      } catch {
        finish({
          outcome: 'disconnected',
          accepted: false,
          requestId: request.requestId,
        });
      }
    });
  }

  async function send(
    type: NativeMessageType,
    payload: NativeMessagePayload,
    callOptions?: { readonly requestId?: string; readonly timeoutMs?: number },
  ): Promise<NativeHandoffResult> {
    const requestId = callOptions?.requestId ?? createId();
    const request = buildNativeMessageRequest(type, payload, requestId);
    if (request === null) {
      return {
        outcome: 'invalid_request',
        accepted: false,
        requestId: isValidUuid(requestId) ? requestId : '',
      };
    }

    if (!runtime) {
      return {
        outcome: 'disconnected',
        accepted: false,
        requestId: request.requestId,
      };
    }

    const timeoutMs = normalizeTimeoutMs(
      callOptions?.timeoutMs,
      defaultTimeoutMs,
    );

    if (typeof runtime.connectNative === 'function') {
      return sendViaPort(
        runtime.connectNative.bind(runtime),
        request,
        timeoutMs,
      );
    }

    if (typeof runtime.sendNativeMessage === 'function') {
      return sendViaOneShot(
        runtime.sendNativeMessage.bind(runtime),
        request,
        timeoutMs,
      );
    }

    return {
      outcome: 'disconnected',
      accepted: false,
      requestId: request.requestId,
    };
  }

  return {
    send,
    ping(callOptions) {
      return send('PING', {}, callOptions);
    },
  };
}

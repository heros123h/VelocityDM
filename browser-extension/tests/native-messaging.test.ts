import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createNativeMessagingClient,
  isValidUuid,
  NATIVE_HOST_NAME,
  NATIVE_PROTOCOL_VERSION,
  validateNativeMessageResponse,
  type NativeMessageRequest,
  type NativePortLike,
  type NativeRuntimeLike,
} from '../utils/native-messaging.ts';

class FakeNativePort implements NativePortLike {
  readonly postedMessages: unknown[] = [];
  disconnected = false;
  private readonly messageListeners = new Set<(msg: unknown) => void>();
  private readonly disconnectListeners = new Set<(arg: unknown) => void>();
  private readonly onPost: ((msg: unknown, port: FakeNativePort) => void) | undefined;

  constructor(onPost?: (msg: unknown, port: FakeNativePort) => void) {
    this.onPost = onPost;
  }

  readonly onMessage = {
    addListener: (cb: (msg: unknown) => void) => {
      this.messageListeners.add(cb);
    },
    removeListener: (cb: (msg: unknown) => void) => {
      this.messageListeners.delete(cb);
    },
  };

  readonly onDisconnect = {
    addListener: (cb: (arg: unknown) => void) => {
      this.disconnectListeners.add(cb);
    },
    removeListener: (cb: (arg: unknown) => void) => {
      this.disconnectListeners.delete(cb);
    },
  };

  postMessage(message: unknown): void {
    this.postedMessages.push(message);
    this.onPost?.(message, this);
  }

  disconnect(): void {
    this.disconnected = true;
  }

  emitMessage(message: unknown): void {
    for (const cb of [...this.messageListeners]) {
      cb(message);
    }
  }

  emitDisconnect(): void {
    for (const cb of [...this.disconnectListeners]) {
      cb(undefined);
    }
  }
}

test('sends SPEC 4.3 request with required UUID requestId only to org.velocitydm.nmh and accepts exact echoed reply', async () => {
  const connectedHosts: string[] = [];
  const ports: FakeNativePort[] = [];

  const runtime: NativeRuntimeLike = {
    connectNative(host: string) {
      connectedHosts.push(host);
      const port = new FakeNativePort((msg, p) => {
        const req = msg as NativeMessageRequest;
        queueMicrotask(() => {
          p.emitMessage({
            requestId: req.requestId,
            ok: true,
            accepted: true,
            appVersion: '1.0.0',
          });
        });
      });
      ports.push(port);
      return port;
    },
  };

  const client = createNativeMessagingClient(runtime, { timeoutMs: 200 });
  const result = await client.send('INTERCEPT_DOWNLOAD', {
    url: 'https://fixture.invalid/downloads/archive.zip',
    suggestedFileName: 'archive.zip',
    fileSize: 4096,
    cookies: [
      {
        name: 'syn_session',
        value: 'synthetic-token-123',
        domain: 'fixture.invalid',
        path: '/',
      },
    ],
  });

  assert.deepEqual(connectedHosts, [NATIVE_HOST_NAME]);
  assert.equal(ports.length, 1);
  assert.equal(ports[0]!.disconnected, true);

  const posted = ports[0]!.postedMessages[0] as NativeMessageRequest;
  assert.equal(posted.protocolVersion, NATIVE_PROTOCOL_VERSION);
  assert.equal(isValidUuid(posted.requestId), true);
  assert.equal(posted.type, 'INTERCEPT_DOWNLOAD');
  assert.equal(posted.payload.url, 'https://fixture.invalid/downloads/archive.zip');

  assert.equal(result.outcome, 'accepted');
  assert.equal(result.accepted, true);
  assert.equal(result.requestId, posted.requestId);
  assert.deepEqual(result.response, {
    requestId: posted.requestId,
    ok: true,
    accepted: true,
    appVersion: '1.0.0',
  });
});

test('fails open when response echoes a mismatched requestId across concurrent requests', async () => {
  const activePorts: Array<{ req: NativeMessageRequest; port: FakeNativePort }> = [];

  const runtime: NativeRuntimeLike = {
    connectNative() {
      const port = new FakeNativePort((msg, p) => {
        activePorts.push({ req: msg as NativeMessageRequest, port: p });
        if (activePorts.length === 2) {
          const first = activePorts[0]!;
          const second = activePorts[1]!;
          // Deliberately swap requestIds between ports: both must fail open!
          first.port.emitMessage({
            requestId: second.req.requestId,
            ok: true,
            accepted: true,
            appVersion: '1.0.0',
          });
          second.port.emitMessage({
            requestId: first.req.requestId,
            ok: true,
            accepted: true,
            appVersion: '1.0.0',
          });
        }
      });
      return port;
    },
  };

  const client = createNativeMessagingClient(runtime, { timeoutMs: 200 });
  const [resA, resB] = await Promise.all([
    client.send('INTERCEPT_DOWNLOAD', {
      url: 'https://fixture.invalid/a.zip',
    }),
    client.send('INTERCEPT_DOWNLOAD', {
      url: 'https://fixture.invalid/b.zip',
    }),
  ]);

  assert.notEqual(resA.requestId, resB.requestId);
  assert.equal(resA.outcome, 'mismatched_request_id');
  assert.equal(resA.accepted, false);
  assert.equal(resB.outcome, 'mismatched_request_id');
  assert.equal(resB.accepted, false);
});

test('fails open on timeout and disconnects port', async () => {
  const ports: FakeNativePort[] = [];
  const runtime: NativeRuntimeLike = {
    connectNative() {
      const port = new FakeNativePort();
      ports.push(port);
      return port;
    },
  };

  const client = createNativeMessagingClient(runtime, { timeoutMs: 25 });
  const result = await client.ping();

  assert.equal(result.outcome, 'timeout');
  assert.equal(result.accepted, false);
  assert.equal(ports[0]!.disconnected, true);
});

test('fails open on host disconnect or connectNative exception', async () => {
  const disconnectRuntime: NativeRuntimeLike = {
    connectNative() {
      return new FakeNativePort((_msg, port) => {
        queueMicrotask(() => {
          port.emitDisconnect();
        });
      });
    },
  };

  const client1 = createNativeMessagingClient(disconnectRuntime, {
    timeoutMs: 200,
  });
  const res1 = await client1.ping();
  assert.equal(res1.outcome, 'disconnected');
  assert.equal(res1.accepted, false);

  const throwingRuntime: NativeRuntimeLike = {
    connectNative() {
      throw new Error('Specified native messaging host not found');
    },
  };

  const client2 = createNativeMessagingClient(throwingRuntime, {
    timeoutMs: 200,
  });
  const res2 = await client2.ping();
  assert.equal(res2.outcome, 'disconnected');
  assert.equal(res2.accepted, false);
});

test('fails open on malformed responses and legacy replies missing requestId', () => {
  const expectedId = '11111111-1111-4111-8111-111111111111';
  const malformedCases: unknown[] = [
    null,
    undefined,
    'ok',
    42,
    [],
    {},
    // Legacy SPEC reply missing requestId must NOT be accepted:
    { ok: true, accepted: true, appVersion: '1.0.0' },
    { requestId: expectedId, ok: 'true', accepted: true, appVersion: '1.0.0' },
    { requestId: expectedId, ok: true, accepted: 1, appVersion: '1.0.0' },
    { requestId: expectedId, ok: true, accepted: true, appVersion: '' },
    { requestId: expectedId, ok: true, accepted: true, appVersion: '1.0.0\n' },
  ];

  for (const raw of malformedCases) {
    const res = validateNativeMessageResponse(raw, expectedId);
    assert.equal(res.outcome, 'malformed');
    assert.equal(res.accepted, false);
  }

  const rejected = validateNativeMessageResponse(
    { requestId: expectedId, ok: true, accepted: false, appVersion: '1.0.0' },
    expectedId,
  );
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.accepted, false);

  const notOk = validateNativeMessageResponse(
    { requestId: expectedId, ok: false, accepted: true, appVersion: '1.0.0' },
    expectedId,
  );
  assert.equal(notOk.outcome, 'rejected');
  assert.equal(notOk.accepted, false);
});

test('supports sendNativeMessage fallback when connectNative is unavailable', async () => {
  const seenHosts: string[] = [];
  const runtime: NativeRuntimeLike = {
    async sendNativeMessage(host: string, message: unknown) {
      seenHosts.push(host);
      const req = message as NativeMessageRequest;
      return {
        requestId: req.requestId,
        ok: true,
        accepted: true,
        appVersion: '1.0.1',
      };
    },
  };

  const client = createNativeMessagingClient(runtime, { timeoutMs: 200 });
  const result = await client.send('DOWNLOAD_MEDIA_STREAM', {
    url: 'https://fixture.invalid/media/master.m3u8',
  });

  assert.deepEqual(seenHosts, [NATIVE_HOST_NAME]);
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.accepted, true);
  assert.equal(result.response?.appVersion, '1.0.1');
});

test('rejects non-HTTP/HTTPS URLs before contacting native runtime and never logs secrets', async () => {
  let connectCount = 0;
  const runtime: NativeRuntimeLike = {
    connectNative() {
      connectCount += 1;
      return new FakeNativePort((msg, port) => {
        const req = msg as NativeMessageRequest;
        port.emitMessage({
          requestId: req.requestId,
          ok: true,
          accepted: true,
          appVersion: '1.0.0',
        });
      });
    },
  };

  const loggedCalls: unknown[][] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: unknown[]) => loggedCalls.push(args);
  console.warn = (...args: unknown[]) => loggedCalls.push(args);
  console.error = (...args: unknown[]) => loggedCalls.push(args);

  try {
    const client = createNativeMessagingClient(runtime, { timeoutMs: 200 });

    for (const badUrl of [
      'file:///C:/Windows/win.ini',
      'javascript:alert(1)',
      'blob:https://fixture.invalid/uuid',
      'data:video/mp4;base64,AAAA',
    ]) {
      const invalid = await client.send('INTERCEPT_DOWNLOAD', { url: badUrl });
      assert.equal(invalid.outcome, 'invalid_request');
      assert.equal(invalid.accepted, false);
    }
    assert.equal(connectCount, 0);

    await client.send('INTERCEPT_DOWNLOAD', {
      url: 'https://fixture.invalid/file.zip',
      cookies: [
        {
          name: 'syn_secret',
          value: 'DO_NOT_LOG_SYNTHETIC_SECRET',
          domain: 'fixture.invalid',
          path: '/',
        },
      ],
    });
    assert.equal(loggedCalls.length, 0);
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
});

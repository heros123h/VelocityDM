/**
 * Browser hand-off client and its App/main wiring.
 *
 * Run with no extra packages:
 *   node --test src/ui/backend/handoff-client.test.mjs
 *
 * Part 1 runs the real handoff-client.ts (Node type stripping) with the real
 * dialog URL validator against an in-memory transport that answers with the
 * desktop's actual reply shapes (`bridge_handoff_ready` → `{ registration }`,
 * `bridge_settle_handoff` → `{ requestId, registration, disposition }`, see
 * src-tauri/src/ipc/handoff.rs): listener-before-ready ordering, StrictMode
 * start/stop/start, registration binding (held pre-ready events, reloads,
 * older starts), payload validation (no headers or cookies, exact URL, UUID
 * request IDs, display-safe metadata) and authoritative settle receipts.
 * Part 2 parses App.tsx / main.tsx with the installed TypeScript compiler and
 * checks the wiring: the dialog is populated from the hand-off and the
 * acceptance is sent only from the effect that opened it with showModal().
 * Nothing is rendered: this is NOT browser or Tauri runtime proof.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ID_A = '3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b';
const ID_B = '8d1c3e2a-5b6f-4a7e-8c9d-0e1f2a3b4c5d';
const URL_A = 'https://dl.example.test/files/archive.zip?sig=abc%2B1';

async function load() {
  const client = await import('./handoff-client.ts');
  const { validateAddDownloadUrl } = await import('../windows/add-download-model.ts');
  return { ...client, validateAddDownloadUrl };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** The desktop's receipt for a settle (handoff.rs `HandoffSettleReceipt`). */
const receipt = (requestId, registration, accepted) => ({
  requestId,
  registration,
  disposition: accepted ? 'recorded' : 'final',
});

/**
 * In-memory transport answering like the desktop. `bridge_handoff_ready`
 * hands out increasing registrations (1, 2, ...) unless `deferReady`, in which
 * case the test answers each call via `answerReady(i, value)` /
 * `failReady(i)`. `settleReply(args)` overrides the settle answer (default:
 * the matching receipt). Several handlers may be live (StrictMode, remount):
 * `emit` reaches all of them, as Tauri's event system would.
 */
function fakeTransport({ settleFails = false, deferListen = false, deferReady = false, settleReply } = {}) {
  const order = [];
  const calls = [];
  const handlers = new Set();
  const unlistened = [];
  const pendingListens = [];
  const pendingReady = [];
  let generation = 0;
  const transport = {
    invoke(command, args) {
      order.push(`invoke:${command}`);
      calls.push({ command, args });
      if (command === 'bridge_handoff_ready') {
        if (deferReady) return new Promise((resolve, reject) => pendingReady.push({ resolve, reject }));
        generation += 1;
        return Promise.resolve({ registration: generation });
      }
      if (command === 'bridge_settle_handoff') {
        if (settleFails) return Promise.reject('HandoffExpired');
        if (settleReply) return settleReply(args);
        return Promise.resolve(receipt(args.requestId, args.registration, args.accepted));
      }
      return Promise.reject('UnknownCommand');
    },
    listen(event, handler) {
      order.push(`listen:${event}`);
      const entry = { event, handler };
      handlers.add(entry);
      const unlisten = () => {
        handlers.delete(entry);
        unlistened.push(event);
      };
      if (!deferListen) return Promise.resolve(unlisten);
      return new Promise((resolve) => pendingListens.push(() => resolve(unlisten)));
    },
  };
  return {
    transport,
    order,
    calls,
    unlistened,
    emit: (payload) => {
      for (const { event, handler } of [...handlers]) {
        if (event === 'bridge://open-add-dialog') handler({ payload });
      }
    },
    resolveListens: () => pendingListens.splice(0).forEach((resolve) => resolve()),
    readyCalls: () => calls.filter((c) => c.command === 'bridge_handoff_ready').length,
    settles: () => calls.filter((c) => c.command === 'bridge_settle_handoff').map((c) => c.args),
    answerReady: (index, value) => pendingReady[index].resolve(value),
    failReady: (index, error = 'BridgeUnavailable') => pendingReady[index].reject(error),
  };
}

/** A distinct valid UUID v4 per index. */
const idN = (n) => `3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f${n.toString(16).padStart(4, '0')}`;

function payload(overrides = {}) {
  const { probeRequest, source, ...rest } = overrides;
  return {
    requestId: ID_A,
    registration: 1,
    probeRequest: {
      url: URL_A,
      pageUrl: 'https://www.example.test/releases',
      suggestedFileName: 'archive.zip',
      ...probeRequest,
    },
    source: { kind: 'download', pageTitle: 'Example Releases', mimeType: 'application/zip', fileSize: 1024, ...source },
    ...rest,
  };
}

// ---------------------------------------------------------------------------
// Part 1: client behaviour
// ---------------------------------------------------------------------------

test('start registers the listener before reporting ready; stop unlistens once', async () => {
  const { createHandoffClient, validateAddDownloadUrl } = await load();
  const fake = fakeTransport();
  const client = createHandoffClient(fake.transport, validateAddDownloadUrl);
  assert.equal(fake.order.length, 0, 'building calls nothing');

  const stop = client.start(() => {});
  await flush();
  assert.deepEqual(fake.order, ['listen:bridge://open-add-dialog', 'invoke:bridge_handoff_ready']);
  stop();
  stop();
  assert.deepEqual(fake.unlistened, ['bridge://open-add-dialog']);
});

test('StrictMode start/stop/start keeps one listener and reports ready once', async () => {
  const { createHandoffClient, validateAddDownloadUrl } = await load();
  const fake = fakeTransport({ deferListen: true });
  const client = createHandoffClient(fake.transport, validateAddDownloadUrl);

  client.start(() => {})(); // effect + cleanup before listen settles
  const received = [];
  const stop = client.start((proposal) => received.push(proposal));
  fake.resolveListens();
  await flush();
  assert.equal(fake.unlistened.length, 1, 'the stopped registration is released when listen settles');
  assert.equal(fake.calls.filter((c) => c.command === 'bridge_handoff_ready').length, 1);

  fake.emit(payload());
  assert.equal(received.length, 1);
  stop();
});

test('a valid hand-off is delivered with exact URL and display-only metadata', async () => {
  const { createHandoffClient, validateAddDownloadUrl } = await load();
  const fake = fakeTransport();
  const client = createHandoffClient(fake.transport, validateAddDownloadUrl);
  const received = [];
  client.start((proposal) => received.push(proposal));
  await flush();

  fake.emit(payload());
  assert.equal(received.length, 1);
  assert.deepEqual({ ...received[0] }, {
    requestId: ID_A,
    url: URL_A,
    kind: 'download',
    pageHost: 'www.example.test',
    pageTitle: 'Example Releases',
    suggestedFileName: 'archive.zip',
    mimeType: 'application/zip',
    fileSize: 1024,
    browserSession: false,
  });
  assert.ok(Object.isFrozen(received[0]));
  assert.ok(!JSON.stringify(received[0]).includes('/releases'), 'the page URL itself is not kept');

  // Minimal payload: only the URL and kind.
  fake.emit({ requestId: ID_B, registration: 1, probeRequest: { url: URL_A }, source: { kind: 'social_video' } });
  assert.equal(received[1].pageHost, null);
  assert.equal(received[1].fileSize, null);
  assert.equal(received[1].kind, 'social_video');
  assert.equal(
    fake.calls.filter((c) => c.command === 'bridge_settle_handoff').length,
    0,
    'the client never acknowledges by itself',
  );
});

test('invalid or credential-bearing payloads are dropped and never acknowledged', async () => {
  const { createHandoffClient, validateAddDownloadUrl } = await load();
  const fake = fakeTransport();
  const client = createHandoffClient(fake.transport, validateAddDownloadUrl);
  const received = [];
  client.start((proposal) => received.push(proposal));
  await flush();

  const cases = {
    'cookies present': payload({ probeRequest: { cookies: [] } }),
    'headers present': payload({ probeRequest: { headers: {} } }),
    'missing requestId': payload({ requestId: undefined }),
    'non-UUID requestId': payload({ requestId: 'abc' }),
    'UUID version 0': payload({ requestId: '3f2b8c1e-4a5d-0e6f-9a7b-1c2d3e4f5a6b' }),
    'URL with credentials': payload({ probeRequest: { url: 'https://u:p@dl.example.test/a.zip' } }),
    'URL with spaces around': payload({ probeRequest: { url: ` ${URL_A}` } }),
    'URL with fragment': payload({ probeRequest: { url: `${URL_A}#x` } }),
    'non-http URL': payload({ probeRequest: { url: 'file:///C:/a.zip' } }),
    'bad page URL': payload({ probeRequest: { pageUrl: 'javascript:alert(1)' } }),
    'unknown kind': payload({ source: { kind: 'drm' } }),
    'missing source': { requestId: ID_A, probeRequest: { url: URL_A } },
    'bad mime': payload({ source: { mimeType: 'Application/Zip' } }),
    'negative size': payload({ source: { fileSize: -1 } }),
    'fractional size': payload({ source: { fileSize: 1.5 } }),
    'bidi title': payload({ source: { pageTitle: 'a\u202eexe.zip' } }),
    'control in name': payload({ probeRequest: { suggestedFileName: 'a\u0007.zip' } }),
    'unknown authorization': payload({ authorization: 'bearer' }),
    'non-string authorization': payload({ authorization: true }),
    'missing registration': payload({ registration: undefined }),
    'registration 0': payload({ registration: 0 }),
    'string registration': payload({ registration: '1' }),
    'fractional registration': payload({ registration: 1.5 }),
    'unsafe registration': payload({ registration: 2 ** 53 }),
    'another registration': payload({ registration: 2 }),
    'not an object': 'bridge',
  };
  for (const [name, raw] of Object.entries(cases)) {
    fake.emit(raw);
    assert.equal(received.length, 0, name);
  }
  // A getter that throws is contained.
  fake.emit(Object.defineProperty({}, 'requestId', { get() { throw new Error(URL_A); } }));
  assert.equal(received.length, 0);
  assert.equal(fake.calls.filter((c) => c.command === 'bridge_settle_handoff').length, 0);
});

test('a browser-authorized hand-off is flagged without any credential', async () => {
  const { createHandoffClient, validateAddDownloadUrl } = await load();
  const fake = fakeTransport();
  const client = createHandoffClient(fake.transport, validateAddDownloadUrl);
  const received = [];
  client.start((proposal) => received.push(proposal));
  await flush();

  fake.emit(payload({ authorization: 'browser_session' }));
  assert.equal(received.length, 1);
  assert.equal(received[0].browserSession, true);
  assert.equal(received[0].requestId, ID_A);
  assert.ok(!('authorization' in received[0]), 'only the boolean is kept');
  assert.equal(fake.calls.filter((c) => c.command === 'bridge_settle_handoff').length, 0);
});

/**
 * A started client that received `ids` under its registration (1).
 * `settlements` maps each delivered requestId to the settlement it came with.
 */
async function deliveredClient(options = {}, ids = [ID_A]) {
  const { createHandoffClient, validateAddDownloadUrl } = await load();
  const fake = fakeTransport(options);
  const client = createHandoffClient(fake.transport, validateAddDownloadUrl);
  const received = [];
  const settlements = new Map();
  client.start((proposal, settlement) => {
    received.push(proposal);
    settlements.set(proposal.requestId, settlement);
  });
  await flush();
  for (const requestId of ids) fake.emit(payload({ requestId }));
  assert.equal(received.length, ids.length, 'fixture: delivered');
  const settle = (requestId, accepted) => settlements.get(requestId).settle(accepted);
  return { fake, client, received, settlements, settle };
}

test('the client exposes no lookup-based settle: only per-delivery settlements answer', async () => {
  const { client, settlements } = await deliveredClient();
  assert.deepEqual(Object.keys(client), ['start'], 'no settle(requestId, …) on the source');
  assert.ok(Object.isFrozen(client));
  const settlement = settlements.get(ID_A);
  assert.ok(Object.isFrozen(settlement), 'its identity cannot be changed');
  assert.deepEqual({ requestId: settlement.requestId, registration: settlement.registration }, { requestId: ID_A, registration: 1 });
});

test('a settlement sends exactly its own ID and delivery registration and needs the matching receipt', async () => {
  const { fake, settle, settlements } = await deliveredClient();
  assert.equal(await settle(ID_A, true), true);
  assert.deepEqual(fake.calls.at(-1), {
    command: 'bridge_settle_handoff',
    args: { requestId: ID_A, accepted: true, registration: 1 },
  });
  assert.equal(await settle(ID_A, false), true);
  assert.deepEqual(fake.calls.at(-1).args, { requestId: ID_A, accepted: false, registration: 1 });

  const fresh = await deliveredClient();
  const before = fresh.fake.calls.length;
  assert.equal(await fresh.settlements.get(ID_A).settle('yes'), false);
  assert.equal(await fresh.settlements.get(ID_A).settle(undefined), false);
  assert.equal(fresh.fake.calls.length, before, 'a malformed answer invokes nothing');
  assert.equal(settlements.has(ID_B), false, 'never delivered: nothing exists that could answer it');
});

test('settle: a transport failure or refusal is never confirmation', async () => {
  const { settle } = await deliveredClient({ settleFails: true });
  assert.equal(await settle(ID_A, true), false, 'desktop refusal → not recorded');
  assert.equal(await settle(ID_A, false), false, 'unconfirmed decline');
  const thrown = await deliveredClient({ settleReply: () => { throw new Error('ipc'); } });
  assert.equal(await thrown.settle(ID_A, false), false, 'a throwing transport → false');
});

test('settle: only the exact correlated receipt counts', async () => {
  const replies = {
    'null (old void reply)': null,
    undefined: undefined,
    'empty object': {},
    'wrong requestId': receipt(ID_B, 1, false),
    'upper-cased requestId': receipt(ID_A.toUpperCase(), 1, false),
    'wrong registration': receipt(ID_A, 2, false),
    'string registration': { requestId: ID_A, registration: '1', disposition: 'final' },
    'acceptance disposition for a decline': receipt(ID_A, 1, true),
    'unknown disposition': { requestId: ID_A, registration: 1, disposition: 'ok' },
    array: [receipt(ID_A, 1, false)],
    'true': true,
  };
  for (const [name, reply] of Object.entries(replies)) {
    const { settle } = await deliveredClient({ settleReply: () => Promise.resolve(reply) });
    assert.equal(await settle(ID_A, false), false, `decline: ${name}`);
  }
  const accept = await deliveredClient({ settleReply: () => Promise.resolve(receipt(ID_A, 1, false)) });
  assert.equal(await accept.settle(ID_A, true), false, 'final is not a recorded acceptance');
});

test('a confirmed decline spends its settlement; an acceptance keeps it for the later decline', async () => {
  const { fake, settle } = await deliveredClient({}, [ID_A, ID_B]);
  assert.equal(await settle(ID_A, true), true);
  assert.equal(await settle(ID_A, false), true, 'the dialog can still be withdrawn');
  const before = fake.calls.length;
  assert.equal(await settle(ID_A, false), false, 'final: nothing more to send for A');
  assert.equal(await settle(ID_A, true), false, 'never an acceptance after the final decline');
  assert.equal(fake.calls.length, before);
  assert.equal(await settle(ID_B, false), true, 'B is unaffected');
});

test('an unconfirmed decline does not spend the settlement: the retry sends again', async () => {
  let fail = true;
  const { fake, settle } = await deliveredClient({
    settleReply: (args) => (fail ? Promise.reject('ipc') : Promise.resolve(receipt(args.requestId, args.registration, args.accepted))),
  });
  assert.equal(await settle(ID_A, false), false);
  fail = false;
  assert.equal(await settle(ID_A, false), true);
  assert.equal(fake.settles().length, 2);
});

for (const [label, busyReply] of [
  ['confirmed', (args) => Promise.resolve(receipt(args.requestId, args.registration, false))],
  ['rejected', () => Promise.reject('ipc transport failed')],
  ['unconfirmed (null)', () => Promise.resolve(null)],
]) {
  test(`>40 ${label} busy declines never affect the settlement of the hand-off still being shown`, async () => {
    let recovering = false;
    const { fake, settle, settlements } = await deliveredClient({
      settleReply: (args) => {
        if (args.requestId === ID_A) {
          return recovering || args.accepted
            ? Promise.resolve(receipt(args.requestId, args.registration, args.accepted))
            : Promise.reject('ipc transport failed');
        }
        return busyReply(args);
      },
    });
    assert.equal(await settle(ID_A, true), true, 'A is shown and accepted');
    const owned = settlements.get(ID_A);
    // 45 later hand-offs (past the old 32-entry correlation bound), each
    // declined as busy with its own settlement while A's dialog stays open.
    for (let i = 1; i <= 45; i += 1) {
      fake.emit(payload({ requestId: idN(i) }));
      const busy = settlements.get(idN(i));
      assert.notEqual(busy, owned);
      await busy.settle(false);
      settlements.delete(idN(i)); // the view drops a busy settlement once it settled
    }
    assert.equal(settlements.size, 1, 'only the owned settlement is still held (by the view)');
    assert.equal(await owned.settle(false), false, 'transport still failing: not confirmed');
    assert.deepEqual(fake.settles().at(-1), { requestId: ID_A, accepted: false, registration: 1 }, 'but A WAS sent');
    recovering = true;
    assert.equal(await owned.settle(false), true, 'after recovery, the exact receipt confirms A');
    assert.deepEqual(fake.settles().at(-1), { requestId: ID_A, accepted: false, registration: 1 });
  });
}

test('the client holds no per-proposal state (nothing to evict, nothing to leak)', () => {
  const source = readFileSync(fileURLToPath(new URL('./handoff-client.ts', import.meta.url)), 'utf8');
  const file = ts.createSourceFile('handoff-client.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const factory = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'createHandoffClient');
  assert.ok(factory?.body);
  const collections = collect(
    factory,
    (n) => ts.isNewExpression(n) && ['Map', 'Set', 'WeakMap', 'Array'].includes(n.expression.getText()),
  );
  assert.deepEqual(collections.map((n) => n.getText()), [], 'no keyed table in the client');
  // Per start: only the bounded pre-ready buffer (`held`, cleared on ready/fail/stop).
  const pushes = methodCalls(factory, 'push').map((n) => n.expression.expression.getText());
  assert.deepEqual(pushes, ['held']);
  assert.ok(!/MAX_CORRELATIONS|correlations/.test(source), 'the FIFO correlation table is gone');
});

test('a throwing view callback does not break the listener', async () => {
  const { createHandoffClient, validateAddDownloadUrl } = await load();
  const fake = fakeTransport();
  const client = createHandoffClient(fake.transport, validateAddDownloadUrl);
  let calls = 0;
  client.start(() => {
    calls += 1;
    throw new Error('view failed');
  });
  await flush();
  fake.emit(payload());
  fake.emit(payload({ requestId: ID_B }));
  assert.equal(calls, 2);
});

// ---------------------------------------------------------------------------
// Part 1b: registration binding (candidate-10)
// ---------------------------------------------------------------------------

async function startedClient(options = {}, clientOptions = {}) {
  const { createHandoffClient, validateAddDownloadUrl } = await load();
  const fake = fakeTransport(options);
  const client = createHandoffClient(fake.transport, validateAddDownloadUrl, clientOptions);
  const received = [];
  const settlements = new Map();
  const stop = client.start((proposal, settlement) => {
    received.push(proposal.requestId);
    settlements.set(proposal.requestId, settlement);
  });
  await flush();
  return { fake, client, received, settlements, stop };
}

test('reload: a delayed event of the earlier registration is dropped before and after ready', async () => {
  // This page is the reloaded one: the desktop will name registration 2; the
  // previous page held 1 and an event admitted under 1 is still in flight.
  const { fake, received, settlements } = await startedClient({ deferReady: true });
  assert.equal(fake.readyCalls(), 1, 'ready sent, reply outstanding');

  fake.emit(payload({ requestId: ID_A, registration: 1 })); // delayed, before the reply
  fake.emit(payload({ requestId: ID_B, registration: 2 })); // this page's, before the reply
  await flush();
  assert.deepEqual(received, [], 'nothing is delivered before the registration is known');

  fake.answerReady(0, { registration: 2 });
  await flush();
  assert.deepEqual(received, [ID_B], 'the held event with exactly this registration only');

  fake.emit(payload({ requestId: ID_A, registration: 1 })); // delayed, after the reply
  fake.emit(payload({ requestId: idN(9), registration: 3 })); // not issued to this page
  assert.deepEqual(received, [ID_B], 'other registrations are dropped after ready too');

  assert.deepEqual([...settlements.keys()], [ID_B], 'no settlement exists for the stale proposal');
  assert.equal(settlements.get(ID_B).registration, 2);
  assert.equal(await settlements.get(ID_B).settle(true), true);
  assert.deepEqual(fake.settles(), [{ requestId: ID_B, accepted: true, registration: 2 }]);
});

test('a failed or malformed ready reply leaves the registration unknown: every event is dropped', async () => {
  const replies = {
    'transport failure': (fake) => fake.failReady(0),
    'null (old void reply)': (fake) => fake.answerReady(0, null),
    'empty object': (fake) => fake.answerReady(0, {}),
    'registration 0': (fake) => fake.answerReady(0, { registration: 0 }),
    'string registration': (fake) => fake.answerReady(0, { registration: '1' }),
    'fractional registration': (fake) => fake.answerReady(0, { registration: 1.5 }),
    'unsafe registration': (fake) => fake.answerReady(0, { registration: 2 ** 53 }),
    'bare number': (fake) => fake.answerReady(0, 1),
  };
  for (const [name, answer] of Object.entries(replies)) {
    const { fake, received, settlements } = await startedClient({ deferReady: true });
    fake.emit(payload()); // held
    answer(fake);
    await flush();
    fake.emit(payload({ requestId: ID_B })); // after the reply
    assert.deepEqual(received, [], `${name}: never guessed`);
    assert.equal(settlements.size, 0, `${name}: no settlement was handed out`);
    assert.deepEqual(fake.settles(), [], `${name}: nothing settled`);
    assert.equal(fake.readyCalls(), 1, `${name}: not retried`);
  }
});

test('events held before ready are bounded in number', async () => {
  const { DEFAULT_MAX_PRE_READY } = await load();
  const { fake, received } = await startedClient({ deferReady: true });
  for (let i = 1; i <= DEFAULT_MAX_PRE_READY + 4; i += 1) fake.emit(payload({ requestId: idN(i) }));
  fake.answerReady(0, { registration: 1 });
  await flush();
  assert.deepEqual(
    received,
    Array.from({ length: DEFAULT_MAX_PRE_READY }, (_, i) => idN(i + 1)),
    'the first ones only; the overflow is dropped (the browser keeps its download)',
  );
});

test('events held before ready are bounded in age', async () => {
  let clock = 0;
  const { fake, received } = await startedClient({ deferReady: true }, { now: () => clock, preReadyMaxAgeMs: 1_500 });
  fake.emit(payload({ requestId: ID_A })); // t = 0
  clock = 1_000;
  fake.emit(payload({ requestId: ID_B })); // t = 1000
  clock = 1_600;
  fake.answerReady(0, { registration: 1 });
  await flush();
  assert.deepEqual(received, [ID_B], 'an event held longer than the budget is dropped');
});

test('stop while ready is outstanding: the late reply delivers nothing', async () => {
  const { fake, received, stop } = await startedClient({ deferReady: true });
  fake.emit(payload());
  stop();
  assert.deepEqual(fake.unlistened, ['bridge://open-add-dialog']);
  fake.answerReady(0, { registration: 1 });
  await flush();
  fake.emit(payload({ requestId: ID_B }));
  assert.deepEqual(received, []);
});

test('only the most recent start owns the callback; ready calls are serialized', async () => {
  const { createHandoffClient, validateAddDownloadUrl } = await load();
  const fake = fakeTransport({ deferReady: true });
  const client = createHandoffClient(fake.transport, validateAddDownloadUrl);
  const first = [];
  const second = [];
  const stopFirst = client.start((proposal) => first.push(proposal.requestId));
  await flush();
  assert.equal(fake.readyCalls(), 1);
  stopFirst();
  client.start((proposal) => second.push(proposal.requestId));
  await flush();
  assert.equal(fake.readyCalls(), 1, 'the second ready waits for the first reply');

  fake.answerReady(0, { registration: 1 });
  await flush();
  assert.equal(fake.readyCalls(), 2, 'then the second start registers');
  fake.emit(payload({ requestId: ID_A, registration: 1 })); // held by the second start
  fake.answerReady(1, { registration: 2 });
  await flush();
  assert.deepEqual(second, [], "the first start's registration is not the second's");
  fake.emit(payload({ requestId: ID_B, registration: 2 }));
  assert.deepEqual(second, [ID_B]);
  assert.deepEqual(first, [], 'the stopped start never delivers');
});

test('an older start that was never stopped loses the callback to a newer one', async () => {
  const { createHandoffClient, validateAddDownloadUrl } = await load();
  const fake = fakeTransport();
  const client = createHandoffClient(fake.transport, validateAddDownloadUrl);
  const first = [];
  const second = [];
  let firstSettlement = null;
  client.start((proposal, settlement) => {
    first.push(proposal.requestId);
    firstSettlement = settlement;
  });
  await flush();
  fake.emit(payload({ requestId: ID_A, registration: 1 }));
  assert.deepEqual(first, [ID_A]);

  client.start((proposal) => second.push(proposal.requestId));
  await flush();
  fake.emit(payload({ requestId: idN(1), registration: 1 }));
  fake.emit(payload({ requestId: ID_B, registration: 2 }));
  assert.deepEqual(first, [ID_A], 'the older start no longer owns the callback');
  assert.deepEqual(second, [ID_B], 'the newer start gets its own registration only');

  // The older proposal is still settled with exactly its own registration
  // (the desktop refuses it as stale; the client never upgrades it).
  await firstSettlement.settle(false);
  assert.deepEqual(fake.settles().at(-1), { requestId: ID_A, accepted: false, registration: 1 });
});

// ---------------------------------------------------------------------------
// Part 2: App / main wiring (AST only)
// ---------------------------------------------------------------------------

function parseTsx(relativePath) {
  const filePath = fileURLToPath(new URL(relativePath, import.meta.url));
  return ts.createSourceFile(filePath, readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function collect(root, predicate) {
  const found = [];
  const visit = (node) => {
    if (predicate(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function jsxNamed(root, name) {
  return collect(
    root,
    (node) =>
      (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) &&
      (ts.isJsxElement(node) ? node.openingElement : node).tagName.getText() === name,
  );
}

function attributes(node) {
  const opening = ts.isJsxElement(node) ? node.openingElement : node;
  const map = new Map();
  for (const attribute of opening.attributes.properties) {
    assert.ok(ts.isJsxAttribute(attribute), 'no spread props');
    const init = attribute.initializer;
    map.set(attribute.name.getText(), init && ts.isJsxExpression(init) ? init.expression?.getText() : 'true');
  }
  return map;
}

function methodCalls(root, name) {
  return collect(
    root,
    (node) => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === name,
  );
}

function enclosingEffect(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isCallExpression(current) && current.expression.getText() === 'useEffect') return current;
  }
  return undefined;
}

test('main.tsx hands the hand-off client to the wired App only', () => {
  const main = parseTsx('../../main.tsx');
  const apps = jsxNamed(main, 'App').map(attributes);
  const wired = apps.find((a) => a.size > 0);
  assert.equal(wired.get('handoff'), 'handoff');
  assert.ok(apps.some((a) => a.size === 0), 'the inert shell still gets no props');
  const built = collect(main, (n) => ts.isCallExpression(n) && n.expression.getText() === 'createHandoffClient');
  assert.equal(built.length, 1);
  assert.equal(built[0].arguments[1].getText(), 'validateAddDownloadUrl', 'the dialog validator re-checks URLs');
});

test('App populates the real dialog and accepts only from the effect that opened it', () => {
  const app = parseTsx('../App.tsx');

  const [dialogWindow] = jsxNamed(app, 'AddDownloadWindow').map(attributes);
  assert.match(dialogWindow.get('initialUrl') ?? '', /handoffProposal\.url/);
  assert.match(dialogWindow.get('source') ?? '', /handoffProposal/);
  assert.match(dialogWindow.get('key') ?? '', /requestId/, 'one fresh dialog per hand-off');

  assert.equal(methodCalls(app, 'start').length, 1, 'App starts the hand-off listener once');
  const settles = methodCalls(app, 'settle');
  assert.equal(settles.length, 3, 'busy decline, owned dismissal, and one open-dialog acceptance');

  // The only call that can pass `true` is the one whose effect also called
  // showModal(), and it passes the dialog's real open state.
  const showModal = methodCalls(app, 'showModal');
  assert.equal(showModal.length, 2, 'initial display and already-owned native-close recovery');
  const initialDisplays = showModal.filter((call) => enclosingEffect(call));
  assert.equal(initialDisplays.length, 1, 'only initial display runs in an effect');
  const openEffect = enclosingEffect(initialDisplays[0]);
  assert.ok(openEffect, 'showModal runs in an effect');
  const accepting = settles.filter((call) => enclosingEffect(call) === openEffect);
  assert.equal(accepting.length, 1, 'acceptance is sent from the effect that opened the dialog');
  assert.equal(accepting[0].arguments.length, 1);
  assert.equal(accepting[0].arguments[0].getText(), 'shown', 'accepted = the dialog is really open');
  assert.equal(accepting[0].expression.expression.getText(), 'owner.settlement', "through the dialog's own settlement");
  const shownDeclarations = collect(openEffect, (n) => ts.isVariableDeclaration(n) && n.name.getText() === 'shown');
  assert.deepEqual(shownDeclarations.map((n) => n.initializer?.getText()), ['session.element !== null']);
  const displayedElementGuards = collect(openEffect, (n) => ts.isIfStatement(n) && n.expression.getText() === 'dialog.open');
  assert.deepEqual(displayedElementGuards.map((n) => n.thenStatement.getText()), ['session.element = dialog;']);

  const declining = settles.filter((call) => call !== accepting[0]);
  assert.deepEqual(declining.map((call) => call.arguments.map((a) => a.getText())), [['false'], ['false']]);
  assert.deepEqual(
    declining.map((call) => call.expression.expression.getText()),
    ['settlement', 'owner.settlement'],
    "busy declines use the busy proposal's own settlement; dismissals the owned one",
  );
  // The owned session keeps exactly the settlement delivered with its proposal.
  const begins = collect(app, (n) => ts.isCallExpression(n) && n.expression.getText() === 'beginAddDialog' && n.arguments.length === 1 && ts.isObjectLiteralExpression(n.arguments[0]));
  assert.equal(begins.length, 1);
  assert.equal(begins[0].arguments[0].getText(), '{ requestId: proposal.requestId, settlement, proposal }');
  assert.equal(jsxNamed(app, 'button').length, 0, 'App still renders no button of its own');
});

test('a browser-authorized dialog only gets bindings scoped to its own requestId', () => {
  const app = parseTsx('../App.tsx');
  const text = app.getFullText();
  // The scoped bindings come from the injected factory, keyed by the proposal's ID.
  const built = collect(app, (n) => ts.isCallExpression(n) && n.expression.getText() === 'handoffBindings');
  assert.equal(built.length, 1);
  assert.equal(built[0].arguments[0].getText(), 'handoffProposal.requestId');
  // For a browser session the dialog never falls back to the shared bindings.
  assert.match(text, /const onProbe = browserSession \? sessionBindings\?\.onProbe : sharedProbe;/);
  assert.match(text, /const createDraft = browserSession \? sessionBindings\?\.createDraft : sharedDraft;/);
  assert.match(text, /const createSubmit = browserSession \? undefined : sharedSubmit;/);

  const main = parseTsx('../../main.tsx');
  const wired = jsxNamed(main, 'App').map(attributes).find((a) => a.size > 0);
  assert.equal(wired.get('handoffBindings'), 'bindings.forHandoff');
});

test('forHandoff adds only the hand-off ID to the same probe and create commands', async () => {
  const client = await import('./download-client.ts');
  const { createProbeBridge } = await import('../windows/probe-bridge.ts');
  const { createCreateDownloadBridge } = await import('../windows/create-download-bridge.ts');
  const calls = [];
  const transport = {
    invoke(command, args) {
      calls.push({ command, args });
      if (command === 'probe_url') {
        return Promise.resolve({
          url: args.req.url,
          finalUrl: args.req.url,
          engineKind: 'multipart',
          suggestedFileName: 'archive.zip',
          suggestedSaveDir: 'C:\\Downloads',
          category: 'compressed',
          totalBytes: 10,
          resumable: false,
        });
      }
      if (command === 'create_download') {
        return Promise.resolve({
          id: 'd1', url: args.input.url, fileName: 'archive.zip', saveDir: 'C:\\Downloads',
          category: 'compressed', engineKind: 'multipart', status: 'queued', totalBytes: 10,
          downloadedBytes: 0, speedBps: 0, etaSeconds: null, resumable: false, maxConnections: 1,
          queueId: 'main', createdAt: 1, segments: [],
        });
      }
      return Promise.resolve(null);
    },
    listen: () => Promise.resolve(() => {}),
  };
  const bindings = client.createShippingBindings(transport, { createProbeBridge, createCreateDownloadBridge });
  assert.equal(calls.length, 0, 'building calls nothing');
  assert.equal(bindings.forHandoff('not-a-uuid'), null);
  const scoped = bindings.forHandoff(ID_A);
  assert.equal(calls.length, 0, 'scoping calls nothing');

  const summary = await scoped.onProbe(URL_A, new AbortController().signal);
  assert.deepEqual(calls.at(-1), { command: 'probe_url', args: { req: { url: URL_A }, handoffRequestId: ID_A } });
  const input = scoped.createDraft.build({ url: URL_A, summary, startImmediately: true, maxConnections: 1 });
  assert.ok(input !== null);
  assert.ok(!('cookies' in input) && !('headers' in input), 'no credential fields in the DTO');
  await scoped.createDraft.onCreate(input);
  assert.deepEqual(calls.at(-1), { command: 'create_download', args: { input, handoffRequestId: ID_A } });

  // The shared bindings stay exactly as before.
  await bindings.onProbe(URL_A, new AbortController().signal);
  assert.deepEqual(calls.at(-1), { command: 'probe_url', args: { req: { url: URL_A } } });
});

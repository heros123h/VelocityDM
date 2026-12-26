/**
 * Shipping entrypoint wiring (main.tsx → App → views / Add dialog).
 *
 * Run with no extra packages:
 *   node --test src/ui/app-wiring.test.mjs
 *
 * Part 1 parses main.tsx and App.tsx with the installed TypeScript compiler
 * (no type checking, no emit) and checks the JSX/AST wiring. Part 2 runs the
 * real shipping composition (`createShippingBindings` with the real probe and
 * create bridges and the real create-draft model) against an in-memory
 * transport. Nothing is rendered: this is NOT browser or Tauri runtime proof.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// ---------------------------------------------------------------------------
// AST helpers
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

/** JSX attribute name → initializer expression text (`true` when bare). */
function attributeMap(node) {
  const opening = ts.isJsxElement(node) ? node.openingElement : node;
  const map = new Map();
  for (const attribute of opening.attributes.properties) {
    assert.ok(ts.isJsxAttribute(attribute), 'no spread props in the shipping wiring');
    const init = attribute.initializer;
    map.set(attribute.name.getText(), init && ts.isJsxExpression(init) ? init.expression?.getText() : 'true');
  }
  return map;
}

function imports(sourceFile) {
  return sourceFile.statements.filter(ts.isImportDeclaration).map((d) => d.moduleSpecifier.text);
}

// ---------------------------------------------------------------------------
// Part 1: structure
// ---------------------------------------------------------------------------

test('main.tsx renders the one App with the shipping bindings, inert without Tauri', () => {
  const main = parseTsx('../main.tsx');
  assert.ok(!imports(main).some((s) => /lab/i.test(s)), 'main.tsx must not import a lab entry');
  assert.equal(jsxNamed(main, 'StrictMode').length, 1, 'main.tsx keeps StrictMode');

  const calls = collect(
    main,
    (node) => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'createShippingBindings',
  );
  assert.equal(calls.length, 1, 'bindings are built once, outside React');
  assert.equal(
    collect(main, (node) => ts.isCallExpression(node) && node.expression.getText() === 'isTauri').length,
    1,
    'bindings are only built inside the Tauri WebView',
  );

  const apps = jsxNamed(main, 'App').map(attributeMap);
  assert.equal(apps.length, 2, 'one inert <App /> and one wired <App>');
  assert.ok(apps.some((a) => a.size === 0), 'inert shell renders <App /> with no props');
  const wired = apps.find((a) => a.size > 0);
  assert.equal(wired.get('onProbe'), 'bindings.onProbe');
  assert.equal(wired.get('createDraft'), 'bindings.createDraft');
  assert.equal(wired.get('downloads'), 'bindings.client');
});

test('App subscribes to the injected store and forwards it to the view and dialog', () => {
  const app = parseTsx('./App.tsx');

  const props = app.statements.filter(ts.isInterfaceDeclaration).find((d) => d.name.text === 'AppProps');
  for (const name of ['onProbe', 'createSubmit', 'createDraft', 'downloads']) {
    const member = props.members.find((m) => m.name?.getText() === name);
    assert.ok(member?.questionToken, `AppProps.${name} must be optional`);
  }

  const callee = (name) =>
    collect(app, (node) => ts.isCallExpression(node) && node.expression.getText().endsWith(name)).length;
  assert.equal(callee('useSyncExternalStore'), 1, 'App reads the store with useSyncExternalStore');
  assert.ok(callee('.retain') >= 1, 'App retains a session while mounted');
  assert.ok(callee('.subscribe') >= 1 && callee('.getSnapshot') >= 1, 'App subscribes to the injected store');

  const [view] = jsxNamed(app, 'DownloadsView').map(attributeMap);
  assert.equal(view.get('controls'), 'downloads', 'view receives the real controls');
  assert.match(view.get('downloads') ?? '', /snapshot/, 'view receives the subscribed snapshot');
  assert.equal(view.get('connection'), 'connection');

  const [dialog] = jsxNamed(app, 'AddDownloadWindow').map(attributeMap);
  assert.equal(dialog.get('onProbe'), 'onProbe');
  assert.equal(dialog.get('createSubmit'), 'createSubmit');
  assert.equal(dialog.get('createDraft'), 'createDraft');
});

// ---------------------------------------------------------------------------
// Part 2: behaviour of the shipping composition
// ---------------------------------------------------------------------------

const URL_A = 'https://downloads.example.test/files/a.bin?sig=abc%2B1';
const SAVE_DIR = 'C:\\Downloads';

function dto(id, overrides = {}) {
  return {
    id,
    url: URL_A,
    fileName: `${id}.bin`,
    saveDir: SAVE_DIR,
    category: 'general',
    engineKind: 'multipart',
    status: 'queued',
    totalBytes: 1000,
    downloadedBytes: 0,
    speedBps: 0,
    etaSeconds: null,
    resumable: true,
    maxConnections: 8,
    queueId: 'main',
    createdAt: 1,
    segments: [],
    ...overrides,
  };
}

function fakeTransport() {
  const order = [];
  const calls = [];
  const handlers = new Map();
  const unlistened = [];
  let resolveList;
  const transport = {
    invoke(command, args) {
      order.push(`invoke:${command}`);
      calls.push({ command, args });
      if (command === 'list_downloads') return new Promise((resolve) => (resolveList = resolve));
      if (command === 'probe_url') {
        return Promise.resolve({
          url: args.req.url,
          finalUrl: args.req.url,
          engineKind: 'multipart',
          suggestedFileName: 'a.bin',
          suggestedSaveDir: SAVE_DIR,
          category: 'compressed',
          totalBytes: 1000,
          resumable: true,
        });
      }
      if (command === 'create_download') return Promise.resolve(dto('created', { createdAt: 9 }));
      return Promise.resolve(null);
    },
    listen(event, handler) {
      order.push(`listen:${event}`);
      handlers.set(event, handler);
      return Promise.resolve(() => unlistened.push(event));
    },
  };
  return {
    transport,
    order,
    calls,
    unlistened,
    emit: (event, payload) => handlers.get(event)?.({ payload }),
    resolveList: (items) => resolveList(items),
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function loadShipping() {
  const client = await import('./backend/download-client.ts');
  const { createProbeBridge } = await import('./windows/probe-bridge.ts');
  const { createCreateDownloadBridge } = await import('./windows/create-download-bridge.ts');
  const draft = await import('./windows/create-draft-model.ts');
  const { validateAddDownloadUrl } = await import('./windows/add-download-model.ts');
  return { client, factories: { createProbeBridge, createCreateDownloadBridge }, draft, validateAddDownloadUrl };
}

test('StrictMode retain/release/retain keeps one session; events in flight reconcile over the list', async () => {
  const { client, factories } = await loadShipping();
  const fake = fakeTransport();
  const { client: store } = client.createShippingBindings(fake.transport, factories);
  assert.equal(fake.order.length, 0, 'building the bindings calls nothing');

  // React StrictMode: effect, cleanup, effect — synchronously.
  store.retain()();
  const release = store.retain();
  await flush();
  assert.deepEqual(fake.order, ['listen:download://tick', 'listen:download://state-changed', 'invoke:list_downloads']);
  assert.equal(store.getSnapshot().connection, 'connecting');

  // Reported while list_downloads is in flight: newer than the list snapshot.
  fake.emit('download://state-changed', dto('b', { status: 'downloading', createdAt: 2 }));
  fake.emit('download://tick', [dto('c', { status: 'downloading', speedBps: 500, createdAt: 3 })]);
  fake.resolveList([dto('a'), dto('b', { status: 'queued', createdAt: 2 })]);
  await flush();

  const snap = store.getSnapshot();
  assert.equal(snap.connection, 'connected');
  const byId = new Map(snap.entries.map((e) => [e.item.id, e]));
  assert.deepEqual([...byId.keys()], ['c', 'b', 'a'], 'newest first, nothing synthesized');
  assert.equal(byId.get('b').item.status, 'downloading', 'buffered event wins over the stale list row');
  assert.deepEqual(byId.get('c').speedSamples, [500]);

  // Real controls reach the real commands.
  assert.deepEqual(await store.pause('b'), { ok: true });
  assert.deepEqual(await store.controlQueue('main', 'stop'), { ok: true });
  assert.deepEqual(await store.setGlobalSpeedLimit(250_000), { ok: true });
  assert.deepEqual((await store.resume('nope')).code, 'UnknownDownload');
  assert.deepEqual(
    fake.calls.slice(1).map((c) => [c.command, c.args]),
    [
      ['pause_download', { id: 'b' }],
      ['control_queue', { queueId: 'main', action: 'stop' }],
      ['set_global_speed_limit', { bytesPerSec: 250_000 }],
    ],
  );

  release();
  await flush();
  assert.deepEqual(fake.unlistened.sort(), ['download://state-changed', 'download://tick']);
  assert.equal(store.getSnapshot().connection, 'disconnected');
});

test('Add dialog draft: checked URL + explicit start/queue choice reach create_download unchanged', async () => {
  const { client, factories, draft, validateAddDownloadUrl } = await loadShipping();
  const fake = fakeTransport();
  const bindings = client.createShippingBindings(fake.transport, factories);

  const summary = await bindings.onProbe(URL_A, new AbortController().signal);
  const context = {
    validation: validateAddDownloadUrl(`  ${URL_A}  `),
    probeAvailable: true,
    verified: { url: URL_A, result: summary },
    maxConnections: draft.initialConnections(bindings.createDraft),
  };

  // No choice yet: nothing is guessed and nothing can be submitted.
  assert.deepEqual(draft.prepareDraft(bindings.createDraft, { ...context, choice: null }), {
    input: null,
    block: 'needsStartChoice',
  });
  // A check of a different URL does not authorize this one.
  assert.equal(
    draft.prepareDraft(bindings.createDraft, { ...context, verified: { url: `${URL_A}x`, result: summary }, choice: 'start' })
      .block,
    'needsProbe',
  );

  for (const [choice, startImmediately] of [
    ['queue', false],
    ['start', true],
  ]) {
    const prepared = draft.prepareDraft(bindings.createDraft, { ...context, choice });
    assert.equal(prepared.block, null);
    assert.deepEqual({ ...prepared.input }, {
      url: URL_A,
      fileName: 'a.bin',
      saveDir: SAVE_DIR,
      category: 'compressed',
      engineKind: 'multipart',
      startImmediately,
      maxConnections: 8,
    });
    await bindings.createDraft.onCreate(prepared.input);
    const sent = fake.calls.at(-1);
    assert.equal(sent.command, 'create_download');
    assert.equal(sent.args.input, prepared.input, 'the built input is sent by identity');
  }
});

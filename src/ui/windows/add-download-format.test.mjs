/**
 * Milestone B: media quality selection in the Add Download window.
 *
 * Run with no extra packages:
 *   node --test src/ui/windows/add-download-format.test.mjs
 *
 * Same approach as add-download-shell.test.mjs: no DOM renderer is installed,
 * so the real module-level helpers (and, for the click test, the real create
 * lifecycle and `handleCreate`) are extracted from AddDownloadWindow.tsx with
 * the installed TypeScript compiler, transpiled and run. create-draft-model.ts
 * is imported directly (Node type stripping). Only React's `useState` is
 * emulated. Nothing is rendered, so this is NOT browser proof.
 *
 * All fixtures are synthetic (`*.example.test`); every handler is in-memory.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// ---------------------------------------------------------------------------
// Source extraction
// ---------------------------------------------------------------------------

const WINDOW_PATH = new URL('./AddDownloadWindow.tsx', import.meta.url);
const MODEL_PATH = new URL('./create-draft-model.ts', import.meta.url);

function parse(url, kind) {
  return ts.createSourceFile(url.pathname, readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true, kind);
}

const WINDOW = parse(WINDOW_PATH, ts.ScriptKind.TSX);

function declaredNames(statement) {
  if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
    return statement.name ? [statement.name.text] : [];
  }
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations
      .filter((declaration) => ts.isIdentifier(declaration.name))
      .map((declaration) => declaration.name.text);
  }
  return [];
}

function topLevelStatements(names) {
  const statements = WINDOW.statements.filter((statement) =>
    declaredNames(statement).some((name) => names.includes(name)),
  );
  const found = new Set(statements.flatMap(declaredNames));
  for (const name of names) {
    assert.ok(found.has(name), `harness: AddDownloadWindow.tsx must declare ${name}`);
  }
  return statements;
}

function transpile(source) {
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    fileName: 'add-download-format-extract.ts',
  }).outputText;
}

/** Evaluates the named top-level helpers and returns `exports` from them. */
function loadHelpers(names, exports) {
  const source = topLevelStatements(names)
    .map((statement) => statement.getText(WINDOW))
    .join('\n');
  return new Function(`${transpile(source)}\nreturn { ${exports.join(', ')} };`)();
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

// ---------------------------------------------------------------------------
// Synthetic fixtures
// ---------------------------------------------------------------------------

const MEDIA_URL = 'https://media.example.test/watch/clip?sig=abc%2Fdef';
const PLAIN_URL = 'https://downloads.example.test/files/archive.bin?sig=abc';
const SAVE_DIR = 'C:\\Downloads';

const VIDEO_ID = '137+140';
const MP3_ID = 'mp3-128';

const mediaResult = Object.freeze({
  suggestedFileName: 'clip',
  suggestedSaveDir: SAVE_DIR,
  totalBytes: null,
  resumable: false,
  media: Object.freeze({
    engineKind: 'ytdlp',
    title: 'Synthetic clip',
    durationSec: 12,
    formats: Object.freeze([
      Object.freeze({
        formatId: VIDEO_ID,
        label: '1080p',
        ext: 'mp4',
        resolution: '1920x1080',
        fps: 30,
        estimatedBytes: 5_000_000,
        audioOnly: false,
      }),
      Object.freeze({
        formatId: MP3_ID,
        label: 'Audio',
        ext: 'mp3',
        resolution: null,
        fps: null,
        estimatedBytes: 200_000,
        audioOnly: true,
      }),
    ]),
  }),
});

const plainResult = Object.freeze({
  suggestedFileName: 'archive.bin',
  suggestedSaveDir: SAVE_DIR,
  totalBytes: 1024,
  resumable: true,
});

function mediaInput(mediaFormatId) {
  const input = {
    url: MEDIA_URL,
    fileName: 'clip',
    saveDir: SAVE_DIR,
    category: mediaFormatId === MP3_ID ? 'music' : 'video',
    engineKind: 'ytdlp',
    startImmediately: true,
  };
  if (mediaFormatId !== undefined) input.mediaFormatId = mediaFormatId;
  return Object.freeze(input);
}

const plainInput = Object.freeze({
  url: PLAIN_URL,
  fileName: 'archive.bin',
  saveDir: SAVE_DIR,
  category: 'compressed',
  engineKind: 'multipart',
  startImmediately: false,
  maxConnections: 8,
});

// ---------------------------------------------------------------------------
// Draft model (create-draft-model.ts)
// ---------------------------------------------------------------------------

test('draft model: quality is required, exact, and MP3 reaches build', async () => {
  const model = await import(MODEL_PATH.href);
  const { validateAddDownloadUrl } = await import(new URL('./add-download-model.ts', import.meta.url).href);

  assert.equal(model.initialMediaFormatId(mediaResult), VIDEO_ID, 'preselects the engine’s first format');
  assert.equal(model.initialMediaFormatId(plainResult), null, 'ordinary links have no format');
  assert.equal(model.displayedFileName(mediaResult, MP3_ID), 'clip.mp3');
  assert.equal(model.displayedFileName(mediaResult, VIDEO_ID), 'clip.mp4');
  assert.equal(model.displayedFileName(plainResult, null), 'archive.bin');

  const requests = [];
  const source = {
    build: (request) => {
      requests.push(request);
      return Object.freeze({ ...mediaInput(request.mediaFormatId ?? undefined) });
    },
    onCreate: () => Promise.reject(new Error('must not be called by prepareDraft')),
    maxConnections: { default: 8, max: 16 },
  };
  const base = {
    validation: validateAddDownloadUrl(MEDIA_URL),
    probeAvailable: true,
    verified: { url: MEDIA_URL, result: mediaResult },
    choice: 'queue',
    maxConnections: 8,
  };

  assert.equal(model.prepareDraft(source, { ...base, mediaFormatId: null }).block, 'needsFormat');
  assert.equal(model.prepareDraft(source, { ...base }).block, 'needsFormat', 'absent selection');
  assert.equal(model.prepareDraft(source, { ...base, mediaFormatId: 'MP3-128' }).block, 'needsFormat', 'no loose match');
  assert.equal(model.prepareDraft(source, { ...base, mediaFormatId: 'not-offered' }).block, 'needsFormat');
  assert.equal(requests.length, 0, 'build is not called without a valid quality');

  const ready = model.prepareDraft(source, { ...base, mediaFormatId: MP3_ID });
  assert.equal(ready.block, null);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].mediaFormatId, MP3_ID, 'selected MP3 id is forwarded unchanged');
  assert.equal(requests[0].startImmediately, false);

  // Ordinary link: any stray selection is ignored and never forwarded.
  const plain = model.prepareDraft(source, {
    ...base,
    validation: validateAddDownloadUrl(PLAIN_URL),
    verified: { url: PLAIN_URL, result: plainResult },
    mediaFormatId: MP3_ID,
  });
  assert.equal(plain.block, null);
  assert.equal(requests[1].mediaFormatId, null);
});

// ---------------------------------------------------------------------------
// Window: block union and localized copy
// ---------------------------------------------------------------------------

test('window: every create block, including needsFormat, has English and Vietnamese copy', () => {
  const model = parse(MODEL_PATH, ts.ScriptKind.TS);
  const draftAlias = model.statements.find(
    (statement) => ts.isTypeAliasDeclaration(statement) && statement.name.text === 'CreateDraftBlock',
  );
  assert.ok(draftAlias && ts.isUnionTypeNode(draftAlias.type), 'CreateDraftBlock must be a union');
  const draftBlocks = draftAlias.type.types.map((member) => member.literal.text);
  assert.ok(draftBlocks.includes('needsFormat'));

  const blockAlias = WINDOW.statements.find(
    (statement) => ts.isTypeAliasDeclaration(statement) && statement.name.text === 'CreateBlock',
  );
  assert.ok(blockAlias, 'AddDownloadWindow must declare CreateBlock');
  const windowBlocks = [];
  let includesDraftBlocks = false;
  for (const member of ts.isUnionTypeNode(blockAlias.type) ? blockAlias.type.types : [blockAlias.type]) {
    if (ts.isTypeReferenceNode(member) && member.typeName.getText() === 'CreateDraftBlock') includesDraftBlocks = true;
    else if (ts.isLiteralTypeNode(member)) windowBlocks.push(member.literal.text);
  }
  const allBlocks = new Set([...windowBlocks, ...(includesDraftBlocks ? draftBlocks : [])]);
  for (const block of [...draftBlocks, 'formatMismatch']) {
    assert.ok(allBlocks.has(block), `CreateBlock must include ${block}`);
  }

  const copyDeclaration = collect(
    WINDOW,
    (node) => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'COPY',
  )[0];
  assert.ok(copyDeclaration?.initializer && ts.isObjectLiteralExpression(copyDeclaration.initializer));
  const property = (object, name) =>
    object.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === name)?.initializer;

  const texts = {};
  for (const locale of ['en', 'vi']) {
    const localeCopy = property(copyDeclaration.initializer, locale);
    assert.ok(localeCopy && ts.isObjectLiteralExpression(localeCopy), `COPY.${locale}`);
    const create = property(localeCopy, 'create');
    assert.ok(create && ts.isObjectLiteralExpression(create), `COPY.${locale}.create`);
    for (const block of allBlocks) {
      const value = property(create, block);
      assert.ok(
        value && ts.isStringLiteralLike(value) && value.text.trim() !== '',
        `COPY.${locale}.create.${block} must be non-empty text`,
      );
    }
    const result = property(localeCopy, 'result');
    for (const key of ['quality', 'qualityPlaceholder', 'qualityHint', 'audioOnly']) {
      const value = property(result, key);
      assert.ok(value && ts.isStringLiteralLike(value) && value.text.trim() !== '', `COPY.${locale}.result.${key}`);
    }
    texts[locale] = property(create, 'needsFormat').text;
  }
  assert.notEqual(texts.en, texts.vi, 'needsFormat must be translated');
});

test('window: the quality <select> lists offered ids and is locked while submitting', () => {
  const component = WINDOW.statements.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === 'AddDownloadWindow',
  );
  assert.ok(component?.body);
  const selects = collect(
    component.body,
    (node) =>
      ts.isJsxElement(node) &&
      node.openingElement.tagName.getText() === 'select' &&
      node.openingElement.attributes.properties.some(
        (p) => ts.isJsxAttribute(p) && p.name.getText() === 'onChange' && p.initializer?.getText() === '{handleFormatChange}',
      ),
  );
  assert.equal(selects.length, 1, 'exactly one quality <select> wired to handleFormatChange');
  const [select] = selects;
  const attribute = (name) =>
    select.openingElement.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText() === name);
  assert.equal(attribute('disabled')?.initializer?.getText(), '{draftLocked}');
  assert.ok(attribute('id'), 'select must have an id for its <label>');
  const optionValues = collect(
    select,
    (node) => ts.isJsxAttribute(node) && node.name.getText() === 'value' && node.parent.parent.tagName?.getText() === 'option',
  ).map((node) => node.initializer.getText());
  assert.ok(optionValues.includes('{format.formatId}'), 'options use the offered format ids verbatim');
  assert.ok(
    collect(select, (node) => ts.isPropertyAccessExpression(node) && node.getText().endsWith('.formats.map')).length === 1,
    'options come from the displayed check’s formats',
  );
});

// ---------------------------------------------------------------------------
// Window: probe snapshot keeps media, ordinary links stay four fields
// ---------------------------------------------------------------------------

test('window: probe snapshot keeps decoded media and drops everything else', () => {
  const { snapshotProbeSummary } = loadHelpers(
    ['snapshotMediaSummary', 'snapshotProbeSummary'],
    ['snapshotProbeSummary'],
  );

  const plain = snapshotProbeSummary({ ...plainResult, url: PLAIN_URL, finalUrl: PLAIN_URL, category: 'compressed' });
  assert.deepEqual(Object.keys(plain).sort(), ['resumable', 'suggestedFileName', 'suggestedSaveDir', 'totalBytes']);

  const noisyMedia = {
    ...mediaResult,
    url: MEDIA_URL,
    media: {
      ...mediaResult.media,
      extra: 'dropped',
      formats: mediaResult.media.formats.map((format) => ({ ...format, raw: 'dropped' })),
    },
  };
  const media = snapshotProbeSummary(noisyMedia);
  assert.equal('url' in media, false);
  assert.deepEqual(media.media, mediaResult.media);
  assert.notEqual(media.media.formats, noisyMedia.media.formats, 'formats are copied, not shared');
});

// ---------------------------------------------------------------------------
// Window: create gate
// ---------------------------------------------------------------------------

test('window gate: requires the selected quality and refuses a stale one', async () => {
  const { validateAddDownloadUrl } = await import(new URL('./add-download-model.ts', import.meta.url).href);
  const { findCreateBlock } = loadHelpers(['readPreparedString', 'findCreateBlock'], ['findCreateBlock']);
  const onProbe = () => Promise.resolve(mediaResult);
  const media = validateAddDownloadUrl(MEDIA_URL);
  const verified = (mediaFormatId) => ({ url: MEDIA_URL, handler: onProbe, result: mediaResult, mediaFormatId });

  assert.equal(findCreateBlock(media, mediaInput(MP3_ID), true, verified(MP3_ID)), null, 'MP3 selected and prepared');
  assert.equal(findCreateBlock(media, mediaInput(VIDEO_ID), true, verified(VIDEO_ID)), null);
  assert.equal(
    findCreateBlock(media, mediaInput(MP3_ID), true, verified(VIDEO_ID)),
    'formatMismatch',
    'input built for an earlier quality is refused',
  );
  assert.equal(findCreateBlock(media, mediaInput(undefined), true, verified(MP3_ID)), 'formatMismatch');
  assert.equal(findCreateBlock(media, mediaInput(MP3_ID), true, verified(null)), 'needsFormat');
  assert.equal(findCreateBlock(media, mediaInput('gone'), true, verified('gone')), 'needsFormat', 'id not offered');

  const plain = validateAddDownloadUrl(PLAIN_URL);
  const plainVerified = { url: PLAIN_URL, handler: onProbe, result: plainResult, mediaFormatId: null };
  assert.equal(findCreateBlock(plain, plainInput, true, plainVerified), null, 'multipart unchanged');
  assert.equal(
    findCreateBlock(plain, { ...plainInput, mediaFormatId: MP3_ID }, true, plainVerified),
    'formatMismatch',
    'ordinary link never carries a format',
  );
});

// ---------------------------------------------------------------------------
// Window: click-time stale-create guard (real lifecycle + handleCreate)
// ---------------------------------------------------------------------------

const LIFECYCLE_HELPERS = [
  'buildCreateEntry',
  'SNAPSHOT_MAX_DEPTH',
  'SNAPSHOT_MAX_NODES',
  'SnapshotRejected',
  'readDataValue',
  'cloneDataOnly',
  'snapshotPreparedInput',
  'readPreparedString',
  'findCreateBlock',
  'currentVerifiedProbe',
];

function extractCreateLifecycle() {
  const component = WINDOW.statements.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === 'AddDownloadWindow',
  );
  const body = component.body.statements;
  const start = body.findIndex((statement) => declaredNames(statement).includes('createHandler'));
  const end = body.findIndex((statement) => declaredNames(statement).includes('createController'));
  assert.ok(start !== -1 && end >= start, 'harness: createHandler … createController');
  const handleCreate = body.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === 'handleCreate',
  );
  assert.ok(handleCreate, 'harness: handleCreate');
  return transpile(
    [
      ...topLevelStatements(LIFECYCLE_HELPERS).map((statement) => statement.getText(WINDOW)),
      'function renderCreateLifecycle({ createSubmit, input, probe, onProbe, verifiedProbeRef }) {',
      ...body.slice(start, end + 1).map((statement) => statement.getText(WINDOW)),
      handleCreate.getText(WINDOW),
      '  return { handleCreate, createController };',
      '}',
    ].join('\n'),
  );
}

function mountSingleInstance(buildRender) {
  const slots = [];
  let cursor = 0;
  let rerender = false;
  const useState = (initial) => {
    const index = cursor;
    cursor += 1;
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
    const setState = (next) => {
      const value = typeof next === 'function' ? next(slots[index]) : next;
      if (!Object.is(value, slots[index])) {
        slots[index] = value;
        rerender = true;
      }
    };
    return [slots[index], setState];
  };
  const renderComponent = buildRender(useState);
  return (props) => {
    for (let pass = 0; pass < 25; pass += 1) {
      cursor = 0;
      rerender = false;
      const output = renderComponent(props);
      if (!rerender) return output;
    }
    throw new Error('harness: too many render-phase updates');
  };
}

test('window click: an input built for the previous quality is never submitted', async () => {
  const { createSubmitController, canSubmit } = await import(new URL('./create-submit-model.ts', import.meta.url).href);
  const { validateAddDownloadUrl } = await import(new URL('./add-download-model.ts', import.meta.url).href);
  const compiled = extractCreateLifecycle();
  const render = mountSingleInstance((useState) =>
    new Function(
      'useState',
      'createSubmitController',
      'canSubmit',
      'validateAddDownloadUrl',
      `${compiled}\nreturn renderCreateLifecycle;`,
    )(useState, createSubmitController, canSubmit, validateAddDownloadUrl),
  );

  const onProbe = () => Promise.resolve(mediaResult);
  const probe = { kind: 'succeeded', result: mediaResult };
  const submitted = [];
  const onCreate = (input) => {
    submitted.push(input);
    return Promise.resolve({ id: 'synthetic-item' });
  };
  // The render's input was built for MP3, but the user has since picked the
  // video quality: the verification ref already carries the new selection.
  const verifiedProbeRef = {
    current: { url: MEDIA_URL, handler: onProbe, result: mediaResult, mediaFormatId: VIDEO_ID },
  };
  const screen = { input: MEDIA_URL, probe, onProbe, verifiedProbeRef };

  const stale = render({ ...screen, createSubmit: { input: mediaInput(MP3_ID), onCreate } });
  stale.handleCreate();
  assert.equal(submitted.length, 0, 'stale quality must not be submitted');
  assert.equal(stale.createController.getState().phase, 'idle');

  // Once the input matches the selection on screen, the click submits once.
  verifiedProbeRef.current = { ...verifiedProbeRef.current, mediaFormatId: MP3_ID };
  const fresh = render({ ...screen, createSubmit: { input: mediaInput(MP3_ID), onCreate } });
  fresh.handleCreate();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].mediaFormatId, MP3_ID);
  assert.ok(Object.isFrozen(submitted[0]), 'the window’s frozen snapshot is submitted');
  assert.equal(fresh.createController.getState().phase, 'accepted');
});

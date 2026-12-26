/**
 * UI-05 RED: AddDownloadWindow local-shell integration (structural review).
 *
 * Run with no extra packages:
 *   node --test src/ui/windows/add-download-shell.test.mjs
 *
 * This parses App.tsx and DownloadsView.tsx with the already-installed
 * TypeScript compiler (TSX source files, no type checking, no emit) and checks
 * the JSX/AST shape only. It is NOT browser proof: nothing is rendered, no
 * dialog is opened, and focus/top-layer behaviour is not exercised.
 *
 * Required shape:
 *   - App imports AddDownloadWindow and renders it inside a native <dialog>.
 *   - App opens that dialog with HTMLDialogElement.showModal().
 *   - App passes an `onAdd…` callback to <DownloadsView>, and DownloadsView
 *     declares that prop and wires it into the 'add' toolbar action's onInvoke.
 *   - <AddDownloadWindow> gets no spread props. Its only possible onProbe is
 *     `onProbe={onProbe}`, forwarded unchanged from App's own optional prop.
 *   - Neither file imports Tauri/IPC modules or calls invoke().
 *
 * Probe seam (post MVP-UI01):
 *   - App declares `AppProps` with an optional `onProbe?: AddDownloadProbeHandler`
 *     (type-only import from ./windows/add-download-model).
 *   - App's props parameter is optional (`= {}`) so `<App />` still works, and
 *     `onProbe` is destructured with no default value. App defines no handler
 *     of its own, so when the caller passes nothing the window receives
 *     `undefined` and keeps its "link checking isn't connected" state with the
 *     check button disabled.
 *   - Default dialog behaviour is still wired: native `close` event cleanup and
 *     focus returned to the opener. App renders no <button> of its own (no
 *     create/start action).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseTsx(relativePath) {
  const filePath = fileURLToPath(new URL(relativePath, import.meta.url));
  const text = readFileSync(filePath, 'utf8');
  return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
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

function findAncestor(node, predicate) {
  for (let current = node.parent; current; current = current.parent) {
    if (predicate(current)) return current;
  }
  return undefined;
}

function openingOf(node) {
  return ts.isJsxElement(node) ? node.openingElement : node;
}

function isJsxNamed(node, name) {
  return (
    (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) &&
    openingOf(node).tagName.getText() === name
  );
}

function jsxElementsNamed(root, name) {
  return collect(root, (node) => isJsxNamed(node, name));
}

function jsxAttributes(node) {
  return openingOf(node).attributes.properties;
}

function jsxAttributeNames(node) {
  return jsxAttributes(node)
    .filter(ts.isJsxAttribute)
    .map((attribute) => attribute.name.getText());
}

function importSpecifiers(sourceFile) {
  return sourceFile.statements
    .filter(ts.isImportDeclaration)
    .map((declaration) => declaration.moduleSpecifier.text);
}

function assertNoIpc(sourceFile, label) {
  const ipcImports = importSpecifiers(sourceFile).filter((specifier) =>
    /@tauri-apps|(^|[/\\])ipc([/\\.]|$)/i.test(specifier),
  );
  assert.deepEqual(ipcImports, [], `${label} must not import Tauri/IPC modules`);

  const invokeCalls = collect(
    sourceFile,
    (node) =>
      ts.isCallExpression(node) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === 'invoke') ||
        (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'invoke')),
  );
  assert.equal(invokeCalls.length, 0, `${label} must not call invoke()`);
}

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

test('shell mounts the local add dialog', () => {
  const app = parseTsx('../App.tsx');
  const view = parseTsx('../components/DownloadsView.tsx');

  // App imports the window component.
  const windowImport = app.statements
    .filter(ts.isImportDeclaration)
    .find((declaration) =>
      /^\.\/windows\/AddDownloadWindow(\.tsx)?$/.test(declaration.moduleSpecifier.text),
    );
  assert.ok(windowImport, 'App must import from ./windows/AddDownloadWindow');
  const namedBindings = windowImport.importClause?.namedBindings;
  const importedNames =
    namedBindings && ts.isNamedImports(namedBindings)
      ? namedBindings.elements.map((element) => element.name.text)
      : [];
  assert.ok(importedNames.includes('AddDownloadWindow'), 'App must import { AddDownloadWindow }');

  // App hosts a native <dialog> containing exactly one AddDownloadWindow.
  assert.ok(jsxElementsNamed(app, 'dialog').length >= 1, 'App must render a native <dialog>');

  const windows = jsxElementsNamed(app, 'AddDownloadWindow');
  assert.equal(windows.length, 1, 'App must render <AddDownloadWindow> exactly once');
  const [addWindow] = windows;
  assert.ok(
    findAncestor(addWindow, (node) => isJsxNamed(node, 'dialog')),
    '<AddDownloadWindow> must be inside the native <dialog>',
  );

  // No spread that could smuggle props in; onProbe, if present, is only the
  // forwarded App prop (see the probe-seam test below).
  assert.equal(
    jsxAttributes(addWindow).filter(ts.isJsxSpreadAttribute).length,
    0,
    '<AddDownloadWindow> must not receive spread props',
  );
  const probeAttributes = jsxAttributes(addWindow).filter(
    (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText() === 'onProbe',
  );
  assert.ok(probeAttributes.length <= 1, '<AddDownloadWindow> must receive onProbe at most once');
  for (const attribute of probeAttributes) {
    const value = attribute.initializer;
    assert.ok(
      value &&
        ts.isJsxExpression(value) &&
        value.expression &&
        ts.isIdentifier(value.expression) &&
        value.expression.text === 'onProbe',
      '<AddDownloadWindow> onProbe must be exactly {onProbe}, forwarded from App props',
    );
  }

  // App opens the dialog modally.
  const showModalCalls = collect(
    app,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'showModal',
  );
  assert.ok(showModalCalls.length >= 1, 'App must open the dialog with showModal()');

  // App hands DownloadsView an add callback.
  const views = jsxElementsNamed(app, 'DownloadsView');
  assert.equal(views.length, 1, 'App must render <DownloadsView> exactly once');
  const addCallbackAttributes = jsxAttributes(views[0]).filter(
    (attribute) => ts.isJsxAttribute(attribute) && /^onAdd/.test(attribute.name.getText()),
  );
  assert.equal(
    addCallbackAttributes.length,
    1,
    '<DownloadsView> must receive exactly one onAdd… callback prop from App',
  );
  const [addCallbackAttribute] = addCallbackAttributes;
  const addPropName = addCallbackAttribute.name.getText();
  const initializer = addCallbackAttribute.initializer;
  assert.ok(
    initializer &&
      ts.isJsxExpression(initializer) &&
      initializer.expression &&
      initializer.expression.getText() !== 'undefined',
    `${addPropName} must be given a callback expression`,
  );

  // DownloadsView declares the prop ...
  const propsInterface = view.statements
    .filter(ts.isInterfaceDeclaration)
    .find((declaration) => declaration.name.text === 'DownloadsViewProps');
  assert.ok(propsInterface, 'DownloadsView must keep a DownloadsViewProps interface');
  assert.ok(
    propsInterface.members.some((member) => member.name?.getText() === addPropName),
    `DownloadsViewProps must declare ${addPropName}`,
  );

  // ... and wires it into the 'add' toolbar action's onInvoke.
  const onInvokeProperties = collect(
    view,
    (node) =>
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      node.name.getText() === 'onInvoke',
  );
  const addWired = onInvokeProperties.some((property) => {
    const scope =
      findAncestor(
        property,
        (node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node),
      ) ?? property;
    const usesProp = collect(scope, (node) => ts.isIdentifier(node) && node.text === addPropName);
    const mentionsAdd = collect(
      scope,
      (node) => ts.isStringLiteralLike(node) && node.text === 'add',
    );
    return usesProp.length > 0 && mentionsAdd.length > 0;
  });
  assert.ok(
    addWired,
    `DownloadsView must set onInvoke for the 'add' toolbar action from ${addPropName}`,
  );

  // Local shell only: no IPC in either file.
  assertNoIpc(app, 'App');
  assertNoIpc(view, 'DownloadsView');
});

test('App exposes an optional onProbe seam and stays inert by default', () => {
  const app = parseTsx('../App.tsx');

  // Type-only import of the handler type; no runtime module is pulled in.
  const modelImport = app.statements
    .filter(ts.isImportDeclaration)
    .find((declaration) =>
      /^\.\/windows\/add-download-model(\.ts)?$/.test(declaration.moduleSpecifier.text),
    );
  assert.ok(modelImport, 'App must import the probe handler type from ./windows/add-download-model');
  const modelClause = modelImport.importClause;
  const modelBindings = modelClause?.namedBindings;
  const handlerSpecifier =
    modelBindings && ts.isNamedImports(modelBindings)
      ? modelBindings.elements.find((element) => element.name.text === 'AddDownloadProbeHandler')
      : undefined;
  assert.ok(handlerSpecifier, 'App must import AddDownloadProbeHandler');
  assert.ok(
    modelClause.isTypeOnly || handlerSpecifier.isTypeOnly,
    'AddDownloadProbeHandler must be a type-only import',
  );

  // AppProps declares an optional, typed onProbe.
  const propsInterface = app.statements
    .filter(ts.isInterfaceDeclaration)
    .find((declaration) => declaration.name.text === 'AppProps');
  assert.ok(propsInterface, 'App must declare an AppProps interface');
  const probeMember = propsInterface.members.find(
    (member) => ts.isPropertySignature(member) && member.name.getText() === 'onProbe',
  );
  assert.ok(probeMember, 'AppProps must declare onProbe');
  assert.ok(probeMember.questionToken, 'AppProps.onProbe must be optional');
  assert.ok(
    probeMember.type &&
      collect(
        probeMember.type,
        (node) => ts.isTypeReferenceNode(node) && node.typeName.getText() === 'AddDownloadProbeHandler',
      ).length === 1,
    'AppProps.onProbe must be typed as AddDownloadProbeHandler',
  );

  // export function App({ onProbe }: AppProps = {}) — props optional, no default handler.
  const appFunction = app.statements
    .filter(ts.isFunctionDeclaration)
    .find((declaration) => declaration.name?.text === 'App');
  assert.ok(appFunction, 'App must be a function declaration');
  assert.ok(
    appFunction.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword),
    'App must be exported',
  );
  assert.equal(appFunction.parameters.length, 1, 'App must take a single props parameter');
  const [propsParam] = appFunction.parameters;
  assert.ok(
    propsParam.type &&
      ts.isTypeReferenceNode(propsParam.type) &&
      propsParam.type.typeName.getText() === 'AppProps',
    'App props parameter must be typed AppProps',
  );
  assert.ok(
    propsParam.questionToken ||
      (propsParam.initializer &&
        ts.isObjectLiteralExpression(propsParam.initializer) &&
        propsParam.initializer.properties.length === 0),
    'App props must be optional (`= {}`) so <App /> keeps working',
  );
  assert.ok(ts.isObjectBindingPattern(propsParam.name), 'App must destructure its props');
  const probeBinding = propsParam.name.elements.find(
    (element) => ts.isIdentifier(element.name) && element.name.text === 'sharedProbe',
  );
  assert.ok(probeBinding, 'App must destructure onProbe');
  assert.ok(
    probeBinding.propertyName?.getText() === 'onProbe',
    'sharedProbe must bind the onProbe prop',
  );
  assert.equal(probeBinding.initializer, undefined, 'onProbe must have no default handler');
  assert.match(app.getFullText(), /const onProbe = browserSession \? sessionBindings\?\.onProbe : sharedProbe/);

  // App only declares and forwards onProbe: it never defines, wraps, calls or
  // reassigns it. Every `onProbe` identifier must be one of: the AppProps
  // member, the destructured binding, the JSX attribute name, or the forwarded
  // `{onProbe}` value.
  const probeIdentifiers = collect(app, (node) => ts.isIdentifier(node) && node.text === 'onProbe');
  for (const identifier of probeIdentifiers) {
    const parent = identifier.parent;
    const allowed =
      ts.isPropertySignature(parent) ||
      ts.isBindingElement(parent) ||
      (ts.isVariableDeclaration(parent) && parent.name === identifier && parent.initializer?.getText() === 'browserSession ? sessionBindings?.onProbe : sharedProbe') ||
      (ts.isPropertyAccessExpression(parent) && parent.name === identifier && parent.expression.getText() === 'sessionBindings' && ts.isConditionalExpression(parent.parent) && parent.parent.whenTrue === parent && ts.isVariableDeclaration(parent.parent.parent) && parent.parent.parent.name.getText() === 'onProbe') ||
      ts.isJsxAttribute(parent) ||
      (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent));
    assert.ok(
      allowed,
      `App must only declare and forward onProbe (unexpected use at ${identifier.getStart()})`,
    );
  }

  // The seam is wired: the window receives the forwarded prop exactly once.
  const [addWindow] = jsxElementsNamed(app, 'AddDownloadWindow');
  assert.ok(addWindow, 'App must render <AddDownloadWindow>');
  const forwarded = jsxAttributes(addWindow).filter(
    (attribute) =>
      ts.isJsxAttribute(attribute) &&
      attribute.name.getText() === 'onProbe' &&
      attribute.initializer &&
      ts.isJsxExpression(attribute.initializer) &&
      attribute.initializer.expression &&
      ts.isIdentifier(attribute.initializer.expression) &&
      attribute.initializer.expression.text === 'onProbe',
  );
  assert.equal(forwarded.length, 1, '<AddDownloadWindow> must receive onProbe={onProbe}');
  assert.ok(
    jsxAttributeNames(addWindow).includes('onCancel'),
    '<AddDownloadWindow> must keep its onCancel handler',
  );

  // Default dialog behaviour preserved: native close cleanup and focus return.
  const [dialog] = jsxElementsNamed(app, 'dialog');
  const onClose = jsxAttributes(dialog).find(
    (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText() === 'onClose',
  );
  assert.ok(
    onClose &&
      onClose.initializer &&
      ts.isJsxExpression(onClose.initializer) &&
      onClose.initializer.expression,
    '<dialog> must keep an onClose cleanup handler',
  );
  const focusCalls = collect(
    app,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'focus',
  );
  assert.ok(focusCalls.length >= 1, 'App must return focus to the dialog opener on close');

  // No create/start action in App itself.
  assert.equal(jsxElementsNamed(app, 'button').length, 0, 'App must not render its own <button>');

  assertNoIpc(app, 'App');
});

// ---------------------------------------------------------------------------
// MVP-UI04M: create single-flight across a handler change (behavioural)
//
// No DOM renderer is installed, so this test extracts the real create-entry
// lifecycle statements (`const createHandler = …` through
// `const createController = …`) and the real `handleCreate` from
// AddDownloadWindow.tsx, together with the real module-level gate helpers it
// calls, transpiles them with the installed TypeScript compiler and runs them
// against the real `createSubmitController` / `canSubmit` and
// `validateAddDownloadUrl`. Only React's `useState` is emulated, for one
// mounted instance: state persists across renders, lazy initializers run once,
// and a setState during render re-runs the render (React's "adjust state during
// render" behaviour). The gate itself is not mocked.
// ---------------------------------------------------------------------------

const UI04M_TOP_LEVEL_HELPERS = new Set([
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
]);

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

/** Builds `renderCreateLifecycle(props)` from the actual AddDownloadWindow source. */
function extractCreateLifecycleSource() {
  const source = parseTsx('./AddDownloadWindow.tsx');

  const helpers = source.statements.filter((statement) =>
    declaredNames(statement).some((name) => UI04M_TOP_LEVEL_HELPERS.has(name)),
  );
  const foundHelpers = new Set(helpers.flatMap(declaredNames));
  for (const name of UI04M_TOP_LEVEL_HELPERS) {
    assert.ok(foundHelpers.has(name), `harness: AddDownloadWindow.tsx must still declare ${name}`);
  }

  const component = source.statements
    .filter(ts.isFunctionDeclaration)
    .find((declaration) => declaration.name?.text === 'AddDownloadWindow');
  assert.ok(component?.body, 'harness: AddDownloadWindow function not found');
  const body = component.body.statements;
  const startIndex = body.findIndex((statement) => declaredNames(statement).includes('createHandler'));
  const endIndex = body.findIndex((statement) => declaredNames(statement).includes('createController'));
  assert.ok(
    startIndex !== -1 && endIndex >= startIndex,
    'harness: AddDownloadWindow must declare createHandler … createController in order',
  );
  const lifecycle = body.slice(startIndex, endIndex + 1);
  const handleCreate = body.find(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === 'handleCreate',
  );
  assert.ok(handleCreate, 'harness: AddDownloadWindow must declare handleCreate');

  const tsSource = [
    ...helpers.map((statement) => statement.getText(source)),
    'function renderCreateLifecycle({ createSubmit, input, probe, onProbe, verifiedProbeRef }) {',
    ...lifecycle.map((statement) => statement.getText(source)),
    handleCreate.getText(source),
    '  return { handleCreate, createController };',
    '}',
  ].join('\n');

  return ts.transpileModule(tsSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    fileName: 'add-download-create-lifecycle.ts',
  }).outputText;
}

/** Minimal `useState` for one mounted component instance (no remounts). */
function mountSingleInstance(buildRender) {
  const slots = [];
  let cursor = 0;
  let rerenderRequested = false;
  const useState = (initial) => {
    const index = cursor;
    cursor += 1;
    if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
    const setState = (next) => {
      const value = typeof next === 'function' ? next(slots[index]) : next;
      if (!Object.is(value, slots[index])) {
        slots[index] = value;
        rerenderRequested = true;
      }
    };
    return [slots[index], setState];
  };
  const renderComponent = buildRender(useState);
  return (props) => {
    for (let pass = 0; pass < 25; pass += 1) {
      cursor = 0;
      rerenderRequested = false;
      const output = renderComponent(props);
      if (!rerenderRequested) return output;
    }
    throw new Error('harness: too many render-phase updates');
  };
}

test('create stays single-flight when the handler changes', async () => {
  const { createSubmitController, canSubmit } = await import('./create-submit-model.ts');
  const { validateAddDownloadUrl } = await import('./add-download-model.ts');
  const compiled = extractCreateLifecycleSource();

  const render = mountSingleInstance(
    (useState) =>
      new Function(
        'useState',
        'createSubmitController',
        'canSubmit',
        'validateAddDownloadUrl',
        `${compiled}\nreturn renderCreateLifecycle;`,
      )(useState, createSubmitController, canSubmit, validateAddDownloadUrl),
  );

  const url = 'https://downloads.example.test/files/archive.bin?sig=abc';
  const result = {
    suggestedFileName: 'archive.bin',
    suggestedSaveDir: 'C:\\Downloads',
    totalBytes: null,
    resumable: true,
  };
  const onProbe = () => Promise.resolve(result);
  const verified = { url, handler: onProbe, result };
  const preparedInput = {
    url,
    fileName: result.suggestedFileName,
    saveDir: result.suggestedSaveDir,
    startImmediately: true,
  };
  const screen = {
    input: url,
    probe: { kind: 'succeeded', result },
    onProbe,
    verifiedProbeRef: { current: verified },
  };

  let resolveFirst;
  let firstCalls = 0;
  const firstHandler = () => {
    firstCalls += 1;
    return new Promise((resolve) => {
      resolveFirst = resolve;
    });
  };
  let secondCalls = 0;
  const secondHandler = () => {
    secondCalls += 1;
    return Promise.resolve({ id: 'second-item' });
  };

  try {
    // First render + click: the first create is in flight.
    const first = render({ ...screen, createSubmit: { input: preparedInput, onCreate: firstHandler } });
    first.handleCreate();
    assert.equal(firstCalls, 1, 'precondition: the first click must call the first handler once');
    assert.equal(first.createController.getState().phase, 'submitting', 'precondition: first create pending');

    // Same mounted dialog: the parent replaces onCreate while the first is pending.
    const second = render({ ...screen, createSubmit: { input: preparedInput, onCreate: secondHandler } });
    second.handleCreate();
  } finally {
    // Settle the first create and flush, so nothing is left pending.
    resolveFirst?.({ id: 'first-item' });
    await new Promise((resolve) => setImmediate(resolve));
  }

  assert.equal(secondCalls, 0, 'MVP_UI04M_DUPLICATE_CREATE');
});

// ---------------------------------------------------------------------------
// MVP-UI05: App forwards an optional create binding (structural only).
// No live invocation: when the caller passes nothing, the window receives
// `undefined` and keeps Add disabled.
// ---------------------------------------------------------------------------

test('App forwards an optional create binding to its dialog', () => {
  const app = parseTsx('../App.tsx');

  // AppProps declares an optional createSubmit typed AddDownloadCreateSubmit.
  const propsInterface = app.statements
    .filter(ts.isInterfaceDeclaration)
    .find((declaration) => declaration.name.text === 'AppProps');
  assert.ok(propsInterface, 'App must declare an AppProps interface');
  const createMember = propsInterface.members.find(
    (member) => ts.isPropertySignature(member) && member.name.getText() === 'createSubmit',
  );
  assert.ok(
    createMember &&
      createMember.questionToken &&
      createMember.type &&
      collect(
        createMember.type,
        (node) => ts.isTypeReferenceNode(node) && node.typeName.getText() === 'AddDownloadCreateSubmit',
      ).length === 1,
    'MVP_UI05_APP_CREATE_RED: AppProps must declare optional createSubmit?: AddDownloadCreateSubmit',
  );

  // Direct destructuring, not renamed, no default.
  const appFunction = app.statements
    .filter(ts.isFunctionDeclaration)
    .find((declaration) => declaration.name?.text === 'App');
  assert.ok(appFunction, 'App must be a function declaration');
  assert.equal(appFunction.parameters.length, 1, 'App must take a single props parameter');
  const [propsParam] = appFunction.parameters;
  assert.ok(ts.isObjectBindingPattern(propsParam.name), 'App must destructure its props');
  const createBinding = propsParam.name.elements.find(
    (element) => ts.isIdentifier(element.name) && element.name.text === 'sharedSubmit',
  );
  assert.ok(createBinding, 'App must destructure createSubmit');
  assert.ok(
    createBinding.propertyName?.getText() === 'createSubmit',
    'sharedSubmit must bind the createSubmit prop',
  );
  assert.equal(createBinding.dotDotDotToken, undefined, 'createSubmit must not be a rest binding');
  assert.equal(createBinding.initializer, undefined, 'createSubmit must have no default');
  assert.match(app.getFullText(), /const createSubmit = browserSession \? undefined : sharedSubmit/);

  // Exactly one existing <AddDownloadWindow>, no spread, createSubmit={createSubmit} once.
  const windows = jsxElementsNamed(app, 'AddDownloadWindow');
  assert.equal(windows.length, 1, 'App must render <AddDownloadWindow> exactly once');
  const [addWindow] = windows;
  assert.equal(
    jsxAttributes(addWindow).filter(ts.isJsxSpreadAttribute).length,
    0,
    '<AddDownloadWindow> must not receive spread props',
  );
  const createAttributes = jsxAttributes(addWindow).filter(
    (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText() === 'createSubmit',
  );
  assert.equal(createAttributes.length, 1, '<AddDownloadWindow> must receive createSubmit exactly once');
  const value = createAttributes[0].initializer;
  assert.ok(
    value &&
      ts.isJsxExpression(value) &&
      value.expression &&
      ts.isIdentifier(value.expression) &&
      value.expression.text === 'createSubmit',
    '<AddDownloadWindow> createSubmit must be exactly {createSubmit}, forwarded from App props',
  );

  assertNoIpc(app, 'App');
});

// ---------------------------------------------------------------------------
// Candidate-06/07 P1: hand-off dialog ownership and dismissal protocol
// (behavioural, no DOM renderer)
//
// Extracts the real hand-off listener (`bridge.start(...)` callback), the real
// acknowledgement effect (the `useEffect` that calls `settle(requestId,
// shown)`) and the real session/cancel/close functions from App.tsx,
// transpiles them with the installed TypeScript compiler and runs them against
// plain ref objects, fake <dialog> elements and a recording hand-off source
// whose `settle` promises the test resolves or rejects. React itself is not
// emulated: state setters only record the latest value, and `commit()` stands
// in for the render+effect pass. The keyed <dialog> is emulated by `commit()`
// handing out a fresh element whenever the key changes; with `reuseDialog`
// one element is shared instead, to prove the ownership guard does not rely
// on remounting. Close events are queued by the fake element and dispatched
// only when the test says so (the browser's queued `close` task); Escape goes
// through the real `cancel` handler and the fake UA closes the element only
// if that event was not prevented. Nothing touches Tauri, IPC or the network.
// This is not browser proof.
// ---------------------------------------------------------------------------

const APP_CLOSE_FUNCTIONS = [
  'beginAddDialog',
  'openAddDialog',
  'finishAddDialogAck',
  'requestAddDialogClose',
  'finishAddDialogDecline',
  'handleAddDialogCancel',
  'handleAddDialogCloseEvent',
  'handleAddDialogClosed',
];

function extractAppHandoffHarness() {
  const app = parseTsx('../App.tsx');
  const appFunction = app.statements
    .filter(ts.isFunctionDeclaration)
    .find((declaration) => declaration.name?.text === 'App');
  assert.ok(appFunction?.body, 'harness: App function not found');
  const body = appFunction.body.statements;

  const functions = APP_CLOSE_FUNCTIONS.map((name) => {
    const found = body.find(
      (statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name,
    );
    assert.ok(found, `harness: App must declare ${name}`);
    return found.getText(app);
  });

  const startCalls = collect(
    appFunction,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'start' &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'bridge',
  );
  assert.equal(startCalls.length, 1, 'harness: App must register exactly one bridge.start listener');
  const listener = startCalls[0].arguments[0];
  assert.ok(listener && ts.isArrowFunction(listener), 'harness: bridge.start takes an arrow listener');

  const ackCalls = collect(
    appFunction,
    (node) =>
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'settle' &&
      node.arguments.length === 1 &&
      ts.isIdentifier(node.arguments[0]) &&
      node.arguments[0].text === 'shown',
  );
  assert.equal(ackCalls.length, 1, 'harness: App must acknowledge with settlement.settle(shown) once');
  assert.equal(
    ackCalls[0].expression.expression.getText(app),
    'owner.settlement',
    'harness: the acknowledgement goes through the owned settlement only',
  );
  const ackEffect = findAncestor(
    ackCalls[0],
    (node) =>
      ts.isArrowFunction(node) &&
      ts.isCallExpression(node.parent) &&
      ts.isIdentifier(node.parent.expression) &&
      node.parent.expression.text === 'useEffect',
  );
  assert.ok(ackEffect, 'harness: the acknowledgement must live in a useEffect callback');
  assert.equal(
    ackEffect.parent.arguments[1]?.getText(app),
    '[addSession]',
    'harness: the acknowledgement effect must depend only on the session',
  );

  const tsSource = [
    'function makeAppHandoffHarness(env) {',
    '  const { addSessionRef, nextSessionIdRef, addOpenerRef, addDialogRef, setAddSession,',
    '    document, HTMLElement } = env;',
    ...functions,
    `  function makeListener(bridge) { return ${listener.getText(app)}; }`,
    `  function runAckEffect(addSession) { return (${ackEffect.getText(app)})(); }`,
    `  return { makeListener, runAckEffect, ${APP_CLOSE_FUNCTIONS.join(', ')} };`,
    '}',
  ].join('\n');
  const compiled = ts.transpileModule(tsSource, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    fileName: 'app-handoff-close.ts',
  }).outputText;
  return new Function(`${compiled}\nreturn makeAppHandoffHarness;`)();
}

class FakeElement {
  constructor() {
    this.isConnected = true;
    this.focusCount = 0;
  }
  focus() {
    this.focusCount += 1;
  }
}

/** A native <dialog> stand-in: logs show/close and queues its `close` event. */
class FakeDialog {
  constructor(shell, name) {
    this.shell = shell;
    this.name = name;
    this.isConnected = true;
    this.open = false;
  }
  showModal() {
    if (this.open) throw new Error('InvalidStateError: already open');
    if (this.shell.failShow) throw new Error('InvalidStateError: not shown');
    this.open = true;
    this.shell.log.push(['showModal', this.name]);
  }
  close() {
    if (!this.open) return;
    this.open = false;
    this.shell.log.push(['close', this.name]);
    this.shell.queuedCloses.push(this);
  }
}

/**
 * One mounted App's hand-off/close wiring with fake dialog elements and source.
 * `makeBridge(record, log)` may supply the hand-off source instead of the
 * default recording one; `record(requestId, accepted)` logs a settle and
 * returns the promise the test answers (e.g. as the transport's invoke result
 * under the real `createHandoffClient`). For `deliver(requestId)` the fake
 * source's `settle(requestId, accepted)` stands behind a per-delivery
 * settlement bound to that requestId (as the real client hands one out with
 * every proposal); the real client builds its own settlements.
 */
function mountAppHandoff({ reuseDialog = false, makeBridge } = {}) {
  const makeHarness = extractAppHandoffHarness();
  // Ordered record of showModal/close/settle, to check what happened first.
  const log = [];
  const queuedCloses = [];
  const shellRecord = { log, queuedCloses, failShow: false };
  let elementCount = 0;
  const newElement = () => {
    elementCount += 1;
    return new FakeDialog(shellRecord, `dialog#${elementCount}`);
  };
  const state = { addSession: null };
  const opener = new FakeElement();
  const env = {
    addSessionRef: { current: null },
    nextSessionIdRef: { current: 0 },
    addOpenerRef: { current: null },
    addDialogRef: { current: newElement() },
    setAddSession: (value) => {
      state.addSession = value;
    },
    document: { activeElement: opener, body: {} },
    HTMLElement: FakeElement,
  };
  const harness = makeHarness(env);

  // Recording source: every settle stays pending until the test answers it.
  const calls = [];
  const record = (requestId, accepted) =>
    new Promise((resolve, reject) => {
      log.push(['settle', requestId, accepted]);
      calls.push({ requestId, accepted, resolve, reject });
    });
  const bridge = makeBridge ? makeBridge(record, log) : { start: () => () => {}, settle: record };
  const listener = harness.makeListener(bridge);
  let committedKey = 'idle';

  const shell = {
    /** Make showModal() of every dialog element throw (not connected / blocked). */
    set failShow(value) {
      shellRecord.failShow = value;
    },
    state,
    env,
    calls,
    log,
    opener,
    /** The hand-off source App's listener settles through. */
    bridge,
    /** App's real `bridge.start(...)` listener (to drive it through a real client). */
    listener,
    /** The <dialog> element currently mounted. */
    get dialog() {
      return env.addDialogRef.current;
    },
    /** requestId of the hand-off whose session owns the dialog, if any. */
    owner: () => env.addSessionRef.current?.handoff?.requestId ?? null,
    /** A hand-off event arrives. */
    deliver: (requestId) =>
      listener(
        { requestId, url: `https://dl.example.test/${requestId}.zip`, browserSession: true },
        Object.freeze({ requestId, registration: 1, settle: (accepted) => bridge.settle(requestId, accepted) }),
      ),
    /** The Add button. */
    openManual: () => harness.openAddDialog(),
    /** Render + commit: the keyed <dialog> remounts when its key changes, then the effect runs. */
    commit: () => {
      const key = state.addSession === null ? 'idle' : state.addSession.id;
      if (key !== committedKey) {
        committedKey = key;
        if (!reuseDialog) env.addDialogRef.current = newElement();
      }
      harness.runAckEffect(state.addSession);
    },
    /** The window's Cancel button (bound to the rendered session). */
    cancelButton: () => harness.requestAddDialogClose(state.addSession),
    /** Escape: the UA fires `cancel` and closes the dialog only if not prevented. */
    pressEscape: () => {
      const target = env.addDialogRef.current;
      const event = {
        currentTarget: target,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      harness.handleAddDialogCancel(event);
      if (!event.defaultPrevented) target.close();
      return event;
    },
    /** The UA closes the dialog without a preventable `cancel`. */
    nativeClose: () => env.addDialogRef.current.close(),
    /** The browser dispatches the queued `close` events now. */
    fireQueuedCloses: () => {
      for (const element of queuedCloses.splice(0)) {
        harness.handleAddDialogCloseEvent({ currentTarget: element });
      }
    },
    /** A close event for an arbitrary element (duplicated / stale delivery). */
    fireCloseEventOn: (element) => harness.handleAddDialogCloseEvent({ currentTarget: element }),
    declines: () => calls.filter((call) => call.accepted === false).map((call) => call.requestId),
    accepts: () => calls.filter((call) => call.accepted === true).map((call) => call.requestId),
    pendingDecline: (requestId) =>
      calls.find((call) => call.accepted === false && call.requestId === requestId),
    /** The most recent decline for requestId (a retry after an unconfirmed one). */
    lastDecline: (requestId) =>
      calls.filter((call) => call.accepted === false && call.requestId === requestId).at(-1),
    logIndex: (...entry) => log.findIndex((item) => JSON.stringify(item) === JSON.stringify(entry)),
  };
  return shell;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const HANDOFF_A = '3f2b8c1e-4a5d-4e6f-9a7b-1c2d3e4f5a6b';
const HANDOFF_B = '8d1c3e2a-5b6f-4a7e-8c9d-0e1f2a3b4c5d';
const HANDOFF_C = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5e';

test('App: the native dialog close event goes through the stale-close guard', () => {
  const app = parseTsx('../App.tsx');
  const [dialog] = jsxElementsNamed(app, 'dialog');
  const onClose = jsxAttributes(dialog).find(
    (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText() === 'onClose',
  );
  assert.equal(
    onClose?.initializer?.expression?.getText(),
    'handleAddDialogCloseEvent',
    '<dialog onClose> must be handleAddDialogCloseEvent',
  );
  const onCancel = jsxAttributes(dialog).find(
    (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText() === 'onCancel',
  );
  assert.equal(
    onCancel?.initializer?.expression?.getText(),
    'handleAddDialogCancel',
    '<dialog onCancel> must be handleAddDialogCancel (native Escape is intercepted)',
  );
  const key = jsxAttributes(dialog).find(
    (attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText() === 'key',
  );
  assert.match(
    key?.initializer?.expression?.getText() ?? '',
    /addSession/,
    '<dialog> must be keyed per session, so every opening gets its own element',
  );
  assertNoIpc(app, 'App');
});

test('App: a hand-off opens fast: showModal, then the acceptance, nothing else', () => {
  const shell = mountAppHandoff();
  shell.deliver(HANDOFF_A);
  assert.equal(shell.state.addSession?.handoff?.requestId, HANDOFF_A, 'the hand-off opens the dialog');
  shell.commit();
  assert.equal(shell.dialog.open, true, 'shown in the same commit');
  assert.deepEqual(shell.log, [
    ['showModal', shell.dialog.name],
    ['settle', HANDOFF_A, true],
  ]);
});

test('App: Escape on a hand-off is prevented and its decline precedes any native close', async () => {
  const shell = mountAppHandoff();
  shell.deliver(HANDOFF_A);
  shell.commit();
  const dialogA = shell.dialog;
  const ackA = shell.calls[0];

  // Escape while the acceptance is still in flight.
  const escape = shell.pressEscape();
  assert.equal(escape.defaultPrevented, true, 'the native cancel is prevented');
  assert.deepEqual(shell.declines(), [HANDOFF_A], 'the decline for the captured requestId is sent');
  assert.equal(dialogA.open, true, 'not physically closed before the decline settled');
  assert.equal(shell.logIndex('close', dialogA.name), -1, 'no close of any kind yet');
  assert.equal(shell.owner(), HANDOFF_A, 'A still owns the dialog');
  assert.notEqual(shell.state.addSession, null, 'the window stays mounted');

  // Meanwhile: a second Escape and a new hand-off change nothing for A.
  assert.equal(shell.pressEscape().defaultPrevented, true);
  shell.deliver(HANDOFF_C);
  assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_C], 'one decline for A; C declined as busy');
  assert.equal(shell.owner(), HANDOFF_A);

  // The acceptance resolving (recorded) does not close it either: the
  // dismissal waits for its own decline.
  ackA.resolve(true);
  await flush();
  assert.equal(dialogA.open, true, 'still held until the decline settles');

  shell.pendingDecline(HANDOFF_A).resolve(true);
  await flush();
  assert.equal(dialogA.open, false, 'closed once the decline settled');
  assert.ok(
    shell.logIndex('settle', HANDOFF_A, false) < shell.logIndex('close', dialogA.name),
    'decline invoked before the physical close',
  );
  assert.equal(shell.state.addSession, null);
  assert.equal(shell.owner(), null, 'ownership released only now');
  assert.equal(shell.opener.focusCount, 1, 'focus returns to the opener');

  // Its own queued close event changes nothing more.
  shell.fireQueuedCloses();
  assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_C], 'no duplicate decline');
  assert.equal(shell.opener.focusCount, 1);
});

test('App: Cancel button follows the same protocol; a false decline keeps the dialog and the retry closes it', async () => {
  const shell = mountAppHandoff();
  shell.deliver(HANDOFF_A);
  shell.commit();
  const dialogA = shell.dialog;

  shell.cancelButton();
  assert.deepEqual(shell.declines(), [HANDOFF_A]);
  assert.equal(dialogA.open, true, 'held while the decline is in flight');

  // A "not recorded" acceptance during the dismissal neither closes early nor declines again.
  shell.calls[0].resolve(false);
  await flush();
  assert.equal(dialogA.open, true);
  assert.deepEqual(shell.declines(), [HANDOFF_A]);

  // `false` is not a confirmed disposition: the same dialog stays open and owned.
  shell.pendingDecline(HANDOFF_A).resolve(false);
  await flush();
  assert.equal(dialogA.open, true, 'an unconfirmed decline keeps the dialog');
  assert.equal(shell.logIndex('close', dialogA.name), -1, 'never closed');
  assert.equal(shell.owner(), HANDOFF_A, 'A still owns the dialog');
  assert.notEqual(shell.state.addSession, null, 'the window stays mounted');
  assert.equal(shell.opener.focusCount, 0);

  // The next Cancel retries the same decline; a confirmation then closes.
  shell.cancelButton();
  assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_A], 'the retry declines A again');
  assert.equal(dialogA.open, true, 'held while the retry is in flight');
  shell.lastDecline(HANDOFF_A).resolve(true);
  await flush();
  assert.equal(dialogA.open, false);
  assert.equal(shell.owner(), null);
  assert.equal(shell.opener.focusCount, 1);
  assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_A]);
});

test('App: a recorded acceptance does not shortcut dismissal; only a confirmed decline closes', async () => {
  const shell = mountAppHandoff();
  shell.deliver(HANDOFF_A);
  shell.commit();
  const dialogA = shell.dialog;
  // The view's acceptance is recorded; the browser commit may still follow.
  shell.calls[0].resolve(true);
  await flush();
  assert.equal(dialogA.open, true);

  const escape = shell.pressEscape();
  assert.equal(escape.defaultPrevented, true);
  assert.deepEqual(shell.declines(), [HANDOFF_A]);
  assert.equal(dialogA.open, true, 'recorded acceptance: still held while the decline is pending');
  assert.equal(shell.logIndex('close', dialogA.name), -1, 'no close of any kind yet');
  assert.equal(shell.owner(), HANDOFF_A, 'A still owns the dialog');
  assert.notEqual(shell.state.addSession, null, 'the window stays mounted');

  // Still owned meanwhile: a new hand-off is declined as busy.
  shell.deliver(HANDOFF_B);
  assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B]);
  assert.equal(shell.owner(), HANDOFF_A);

  // The desktop positively confirms the decline (committed or withdrawn).
  shell.pendingDecline(HANDOFF_A).resolve(true);
  await flush();
  assert.equal(dialogA.open, false, 'closed once the decline was confirmed');
  assert.ok(shell.logIndex('settle', HANDOFF_A, false) < shell.logIndex('close', dialogA.name));
  assert.equal(shell.state.addSession, null);
  assert.equal(shell.owner(), null);
  assert.equal(shell.opener.focusCount, 1);

  shell.fireQueuedCloses();
  assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B], 'no duplicate decline');
  assert.equal(shell.opener.focusCount, 1);
});

for (const [label, answer] of [
  ['false', (call) => call.resolve(false)],
  ['rejected', (call) => call.reject(new Error('transport'))],
]) {
  test(`App: a ${label} decline after a recorded acceptance keeps the dialog and allows a retry`, async () => {
    const shell = mountAppHandoff();
    shell.deliver(HANDOFF_A);
    shell.commit();
    const dialogA = shell.dialog;
    shell.calls[0].resolve(true);
    await flush();

    shell.pressEscape();
    assert.deepEqual(shell.declines(), [HANDOFF_A]);
    answer(shell.lastDecline(HANDOFF_A));
    await flush();
    assert.equal(dialogA.open, true, `a ${label} decline keeps the dialog open`);
    assert.equal(shell.logIndex('close', dialogA.name), -1, 'never closed');
    assert.equal(shell.owner(), HANDOFF_A, 'A still owns the dialog');
    assert.notEqual(shell.state.addSession, null, 'the window stays mounted');
    assert.equal(shell.opener.focusCount, 0);

    // Still owned: a new hand-off is declined as busy.
    shell.deliver(HANDOFF_B);
    assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B]);
    assert.equal(shell.owner(), HANDOFF_A);

    // Retry via Escape: the same decline is sent again and held until confirmed.
    const retry = shell.pressEscape();
    assert.equal(retry.defaultPrevented, true);
    assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B, HANDOFF_A], 'the retry declines A again');
    assert.equal(dialogA.open, true, 'held while the retry is in flight');
    shell.lastDecline(HANDOFF_A).resolve(true);
    await flush();
    assert.equal(dialogA.open, false, 'closed once the retry was confirmed');
    assert.equal(shell.owner(), null);
    assert.equal(shell.state.addSession, null);
    assert.equal(shell.opener.focusCount, 1);

    shell.fireQueuedCloses();
    assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B, HANDOFF_A], 'no duplicate decline');
  });
}

test('App: a decline that fails keeps the dialog owned and the next dismissal retries', async () => {
  const shell = mountAppHandoff();
  shell.deliver(HANDOFF_A);
  shell.commit();
  const dialogA = shell.dialog;
  shell.cancelButton();
  shell.pendingDecline(HANDOFF_A).reject(new Error('transport'));
  await flush();
  assert.equal(dialogA.open, true, 'a rejected decline keeps the dialog');
  assert.equal(shell.owner(), HANDOFF_A);

  shell.cancelButton();
  assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_A]);
  shell.lastDecline(HANDOFF_A).resolve(true);
  await flush();
  assert.equal(dialogA.open, false);
  assert.equal(shell.owner(), null);
});

test('App: an unconfirmed decline after a native close shows the same dialog again for a retry', async () => {
  const shell = mountAppHandoff();
  shell.deliver(HANDOFF_A);
  shell.commit();
  const dialogA = shell.dialog;
  shell.nativeClose();
  shell.fireQueuedCloses();
  assert.deepEqual(shell.declines(), [HANDOFF_A]);
  assert.equal(dialogA.open, false, 'hidden by the browser');

  shell.pendingDecline(HANDOFF_A).resolve(false);
  await flush();
  assert.equal(shell.dialog, dialogA, 'the same element');
  assert.equal(dialogA.open, true, 'shown again so the user can retry');
  assert.equal(shell.owner(), HANDOFF_A);
  assert.equal(shell.opener.focusCount, 0);

  shell.cancelButton();
  assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_A]);
  shell.lastDecline(HANDOFF_A).resolve(true);
  await flush();
  assert.equal(dialogA.open, false);
  assert.equal(shell.owner(), null);
  assert.equal(shell.opener.focusCount, 1);
});

// ---------------------------------------------------------------------------
// Candidate-09 P1: an acceptance that does not come back as recorded is
// uncertain, never proof that nothing was recorded. `false`, a rejection and
// a synchronous throw all take the one confirmed-decline path.
// ---------------------------------------------------------------------------

/** A bridge whose positive settle throws synchronously; declines are recorded. */
const throwingAcceptBridge = (record, log) => ({
  start: () => () => {},
  settle: (requestId, accepted) => {
    if (accepted) {
      log.push(['settle-throw', requestId, accepted]);
      throw new Error('settle threw');
    }
    return record(requestId, accepted);
  },
});

for (const [label, options, answerAck] of [
  ['false', {}, (shell) => shell.calls[0].resolve(false)],
  ['rejected', {}, (shell) => shell.calls[0].reject(new Error('transport'))],
  ['thrown', { makeBridge: throwingAcceptBridge }, () => {}],
]) {
  test(`App: a ${label} acceptance is uncertain: matching decline, dialog held, retry on failure, close on confirmation`, async () => {
    const shell = mountAppHandoff(options);
    shell.deliver(HANDOFF_A);
    shell.commit();
    const dialogA = shell.dialog;
    assert.equal(dialogA.open, true);
    answerAck(shell);
    await flush();

    // The uncertainty sends the matching decline and holds the exact dialog.
    assert.deepEqual(shell.declines(), [HANDOFF_A], `a ${label} acceptance sends the decline for A`);
    assert.equal(dialogA.open, true, 'held while the decline is pending');
    assert.equal(shell.dialog, dialogA, 'the same element');
    assert.equal(shell.logIndex('close', dialogA.name), -1, 'never closed on the acceptance alone');
    assert.equal(shell.owner(), HANDOFF_A, 'A still owns the dialog');
    assert.notEqual(shell.state.addSession, null, 'the window stays mounted');
    assert.equal(shell.opener.focusCount, 0);

    // Pending: a user dismissal does not duplicate it; a new hand-off is busy.
    assert.equal(shell.pressEscape().defaultPrevented, true);
    shell.cancelButton();
    shell.deliver(HANDOFF_B);
    assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B], 'one decline for A; B declined as busy');
    assert.equal(shell.owner(), HANDOFF_A);

    // Rejected decline: still held and owned, and re-armed for a retry.
    shell.pendingDecline(HANDOFF_A).reject(new Error('transport'));
    await flush();
    assert.equal(dialogA.open, true, 'a rejected decline keeps the dialog');
    assert.equal(shell.logIndex('close', dialogA.name), -1);
    assert.equal(shell.owner(), HANDOFF_A);
    assert.equal(shell.opener.focusCount, 0);

    // A false decline: likewise.
    shell.cancelButton();
    assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B, HANDOFF_A], 'the retry declines A again');
    shell.lastDecline(HANDOFF_A).resolve(false);
    await flush();
    assert.equal(dialogA.open, true, 'a false decline keeps the dialog');
    assert.equal(shell.owner(), HANDOFF_A);

    // The terminal confirmation closes exactly A and releases ownership.
    shell.pressEscape();
    assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B, HANDOFF_A, HANDOFF_A]);
    assert.equal(dialogA.open, true, 'held while the retry is in flight');
    shell.lastDecline(HANDOFF_A).resolve(true);
    await flush();
    assert.equal(dialogA.open, false, 'closed once the decline was confirmed');
    assert.ok(shell.logIndex('settle', HANDOFF_A, false) < shell.logIndex('close', dialogA.name));
    assert.equal(shell.owner(), null);
    assert.equal(shell.state.addSession, null);
    assert.equal(shell.opener.focusCount, 1);
    shell.fireQueuedCloses();
    assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B, HANDOFF_A, HANDOFF_A], 'no duplicate decline');
    assert.equal(shell.opener.focusCount, 1);
  });
}

/** The desktop's settle receipt (handoff.rs `HandoffSettleReceipt`). */
const settleReceipt = (requestId, registration, accepted) => ({
  requestId,
  registration,
  disposition: accepted ? 'recorded' : 'final',
});

/**
 * App's real listener and acknowledgement path driven through the real
 * `createHandoffClient`: events reach App only through the client's own
 * `bridge://open-add-dialog` handler (App's `bridge.start(listener)`), the
 * ready reply is answered by the test (`answerReady`) with the desktop's
 * `{ registration }` shape, and every settle stays pending in `shell.calls`
 * until the test answers it with a receipt, a rejection or anything else.
 */
async function mountWithRealClient() {
  const client = await import('../backend/handoff-client.ts');
  const { validateAddDownloadUrl } = await import('./add-download-model.ts');
  const invoked = [];
  const pendingReady = [];
  let eventHandler = null;
  const shell = mountAppHandoff({
    makeBridge: (record) =>
      client.createHandoffClient(
        {
          invoke: (command, args) => {
            invoked.push([command, args]);
            if (command === client.HANDOFF_SETTLE_COMMAND) return record(args.requestId, args.accepted);
            if (command === client.HANDOFF_READY_COMMAND) {
              return new Promise((resolve, reject) => pendingReady.push({ resolve, reject }));
            }
            return Promise.reject('UnknownCommand');
          },
          listen: (event, handler) => {
            if (event === client.HANDOFF_EVENT) eventHandler = handler;
            return Promise.resolve(() => {
              if (eventHandler === handler) eventHandler = null;
            });
          },
        },
        validateAddDownloadUrl,
      ),
  });
  const stop = shell.bridge.start(shell.listener);
  await flush();
  assert.equal(pendingReady.length, 1, 'fixture: ready was sent after the listener');
  return {
    shell,
    stop,
    /** The desktop answers the ready call. */
    answerReady: (value) => pendingReady[0].resolve(value),
    failReady: () => pendingReady[0].reject('BridgeUnavailable'),
    /** The desktop emits a hand-off admitted under `registration`. */
    emit: (requestId, registration) =>
      eventHandler?.({
        payload: {
          requestId,
          registration,
          probeRequest: { url: `https://dl.example.test/${requestId}.zip` },
          source: { kind: 'download' },
        },
      }),
    /** Arguments of every settle that reached the transport. */
    settleArgs: () => invoked.filter(([command]) => command === client.HANDOFF_SETTLE_COMMAND).map(([, args]) => args),
  };
}

test('App: with the real handoff client, an unconfirmed acceptance declines and holds until the exact receipt', async () => {
  const real = await mountWithRealClient();
  const { shell } = real;
  real.answerReady({ registration: 1 });
  await flush();
  real.emit(HANDOFF_A, 1);
  assert.equal(shell.owner(), HANDOFF_A, 'delivered through the real client');
  shell.commit();
  const dialogA = shell.dialog;
  assert.deepEqual(shell.accepts(), [HANDOFF_A], 'the real client sent the acceptance');

  // The acceptance's transport call rejects; the real client collapses it to false.
  shell.calls[0].reject(new Error('ipc transport failed'));
  await flush();
  assert.deepEqual(shell.declines(), [HANDOFF_A], 'App declines A through the real client');
  assert.deepEqual(
    real.settleArgs(),
    [
      { requestId: HANDOFF_A, accepted: true, registration: 1 },
      { requestId: HANDOFF_A, accepted: false, registration: 1 },
    ],
    'exactly the acceptance and then the matching decline, both with the delivery registration',
  );
  assert.equal(dialogA.open, true, 'not closed on the client\'s false');
  assert.equal(shell.owner(), HANDOFF_A);

  // The decline's transport call rejects too (client false): held, retry allowed.
  shell.pendingDecline(HANDOFF_A).reject(new Error('ipc transport failed'));
  await flush();
  assert.equal(dialogA.open, true, 'an unconfirmed decline keeps the dialog');
  assert.equal(shell.logIndex('close', dialogA.name), -1);
  assert.equal(shell.owner(), HANDOFF_A);
  assert.equal(shell.opener.focusCount, 0);

  // Replies that are not the exact receipt are not confirmation either.
  for (const [name, reply] of [
    ['null (the old void reply)', null],
    ['another requestId', settleReceipt(HANDOFF_B, 1, false)],
    ['another registration', settleReceipt(HANDOFF_A, 2, false)],
    ['the acceptance disposition', settleReceipt(HANDOFF_A, 1, true)],
  ]) {
    shell.cancelButton();
    assert.equal(dialogA.open, true, `${name}: held while the retry is pending`);
    shell.lastDecline(HANDOFF_A).resolve(reply);
    await flush();
    assert.equal(dialogA.open, true, `${name}: not confirmation`);
    assert.equal(shell.owner(), HANDOFF_A, name);
  }
  assert.equal(shell.opener.focusCount, 0);

  // Retry; the desktop's exact receipt confirms.
  shell.cancelButton();
  shell.lastDecline(HANDOFF_A).resolve(settleReceipt(HANDOFF_A, 1, false));
  await flush();
  assert.equal(dialogA.open, false, 'closed on the confirmed decline');
  assert.equal(shell.owner(), null);
  assert.equal(shell.state.addSession, null);
  assert.equal(shell.opener.focusCount, 1);
  assert.ok(
    real.settleArgs().every((args) => args.requestId === HANDOFF_A && args.registration === 1),
    'every settle carried A and its delivery registration',
  );
  real.stop();
});

test('App: after a reload, a delayed event of the earlier registration never opens the dialog, before or after ready', async () => {
  // This App is the reloaded page; the desktop names registration 2.
  const real = await mountWithRealClient();
  const { shell } = real;

  // Before the ready reply: one delayed event of the old page (1), one of this page (2).
  real.emit(HANDOFF_A, 1);
  real.emit(HANDOFF_B, 2);
  assert.equal(shell.owner(), null, 'nothing reaches App before the registration is known');
  assert.deepEqual(real.settleArgs(), []);

  real.answerReady({ registration: 2 });
  await flush();
  assert.equal(shell.owner(), HANDOFF_B, 'the held event of this registration opens the dialog');
  shell.commit();
  assert.deepEqual(real.settleArgs(), [{ requestId: HANDOFF_B, accepted: true, registration: 2 }]);
  shell.calls[0].resolve(settleReceipt(HANDOFF_B, 2, true));
  await flush();

  // After the ready reply: the old page's event again, and one never issued here.
  real.emit(HANDOFF_A, 1);
  real.emit(HANDOFF_C, 3);
  assert.equal(shell.owner(), HANDOFF_B, 'B keeps the dialog');
  assert.deepEqual(shell.declines(), [], 'dropped events are not even declined as busy (never taken by the view)');
  assert.ok(real.settleArgs().every((args) => args.registration === 2), 'nothing is ever settled under 1 or 3');

  // A hand-off of this registration while B is shown is declined as busy, with 2.
  real.emit(HANDOFF_C, 2);
  assert.deepEqual(real.settleArgs().at(-1), { requestId: HANDOFF_C, accepted: false, registration: 2 });
  real.stop();
});

/** A distinct valid UUID v4 per index (busy hand-offs). */
const busyId = (n) => `5c4b3a29-1e0f-4d8c-9b7a-${n.toString(16).padStart(12, '0')}`;

test('App: with the real handoff client, >40 rejected busy declines never take the open dialog\'s answer path', async () => {
  const real = await mountWithRealClient();
  const { shell } = real;
  real.answerReady({ registration: 1 });
  await flush();
  real.emit(HANDOFF_A, 1);
  shell.commit();
  const dialogA = shell.dialog;
  assert.equal(dialogA.open, true);
  shell.calls[0].resolve(settleReceipt(HANDOFF_A, 1, true));
  await flush();
  assert.equal(shell.owner(), HANDOFF_A, 'A recorded and shown');

  // 45 hand-offs (well past the old 32-entry correlation bound) arrive while A
  // is open; each busy decline's transport call is rejected (never confirmed).
  const BUSY = 45;
  for (let i = 1; i <= BUSY; i += 1) {
    real.emit(busyId(i), 1);
    assert.equal(shell.owner(), HANDOFF_A, `busy ${i}: A keeps the dialog`);
    shell.pendingDecline(busyId(i)).reject(new Error('ipc transport failed'));
  }
  await flush();
  assert.deepEqual(
    shell.declines(),
    Array.from({ length: BUSY }, (_, i) => busyId(i + 1)),
    'each busy hand-off was declined once with its own ID',
  );
  assert.ok(
    real.settleArgs().slice(1).every((args) => args.accepted === false && args.registration === 1),
    'every busy decline carried its own delivery registration',
  );
  assert.equal(dialogA.open, true);
  assert.equal(shell.dialog, dialogA, 'the same element throughout');

  // Escape while the transport is still failing: A's decline IS sent (its
  // settlement does not depend on any table the busy ones could evict); it
  // is not confirmed, so the exact dialog stays open and owned.
  assert.equal(shell.pressEscape().defaultPrevented, true);
  assert.deepEqual(real.settleArgs().at(-1), { requestId: HANDOFF_A, accepted: false, registration: 1 });
  shell.lastDecline(HANDOFF_A).reject(new Error('ipc transport failed'));
  await flush();
  assert.equal(dialogA.open, true, 'unconfirmed: held');
  assert.equal(shell.owner(), HANDOFF_A);

  // A receipt for a busy ID, or for A under another registration, is not A's receipt.
  shell.cancelButton();
  shell.lastDecline(HANDOFF_A).resolve(settleReceipt(busyId(BUSY), 1, false));
  await flush();
  assert.equal(dialogA.open, true, "a busy hand-off's receipt never closes A");
  shell.cancelButton();
  shell.lastDecline(HANDOFF_A).resolve(settleReceipt(HANDOFF_A, 2, false));
  await flush();
  assert.equal(dialogA.open, true, 'another registration is not confirmation');
  assert.equal(shell.owner(), HANDOFF_A);
  assert.equal(shell.opener.focusCount, 0);

  // Transport recovers: Escape again, the exact authoritative receipt closes exactly A.
  assert.equal(shell.pressEscape().defaultPrevented, true);
  assert.deepEqual(real.settleArgs().at(-1), { requestId: HANDOFF_A, accepted: false, registration: 1 });
  shell.lastDecline(HANDOFF_A).resolve(settleReceipt(HANDOFF_A, 1, false));
  await flush();
  assert.equal(dialogA.open, false, 'closed on the confirmed decline');
  assert.ok(shell.logIndex('settle', HANDOFF_A, false) < shell.logIndex('close', dialogA.name));
  assert.deepEqual(
    shell.log.filter(([kind]) => kind === 'close').map(([, name]) => name),
    [dialogA.name],
    'only the original dialog was ever closed',
  );
  assert.equal(shell.owner(), null);
  assert.equal(shell.state.addSession, null, "the session (and with it A's settlement) is released");
  assert.equal(shell.opener.focusCount, 1);
  const sentForA = real.settleArgs().filter((args) => args.requestId === HANDOFF_A);
  assert.ok(sentForA.every((args) => args.registration === 1), 'A was only ever settled under 1');

  // Released: the next hand-off opens normally (no leftover ownership).
  real.emit(HANDOFF_B, 1);
  assert.equal(shell.owner(), HANDOFF_B);
  shell.fireQueuedCloses();
  assert.equal(shell.owner(), HANDOFF_B, "A's queued close changes nothing");
  real.stop();
});

test('App: a proposal without its own exact settlement is never opened or answered', () => {
  const shell = mountAppHandoff();
  const proposal = { requestId: HANDOFF_A, url: `https://dl.example.test/${HANDOFF_A}.zip`, browserSession: true };
  for (const settlement of [
    undefined,
    null,
    { requestId: HANDOFF_B, registration: 1, settle: () => Promise.resolve(true) },
    { requestId: HANDOFF_A, registration: 1 },
  ]) {
    shell.listener(proposal, settlement);
    assert.equal(shell.owner(), null);
  }
  assert.deepEqual(shell.calls, []);
});

test('App: with the real handoff client, a failed ready reply delivers nothing at all', async () => {
  const real = await mountWithRealClient();
  const { shell } = real;
  real.emit(HANDOFF_A, 1);
  real.failReady();
  await flush();
  real.emit(HANDOFF_B, 1);
  assert.equal(shell.owner(), null, 'the registration is unknown: never guessed');
  assert.equal(shell.state.addSession, null);
  assert.deepEqual(real.settleArgs(), [], 'nothing is settled (the desktop answers "not accepted" itself)');
  real.stop();
});

test('App: a dialog that could not be shown sends a plain decline, holds until it settles, never accepts', async () => {
  for (const answer of [(call) => call.resolve(false), (call) => call.reject(new Error('transport'))]) {
    const shell = mountAppHandoff();
    shell.failShow = true;
    shell.deliver(HANDOFF_A);
    shell.commit();
    assert.equal(shell.dialog.open, false, 'not shown');
    assert.deepEqual(shell.accepts(), [], 'no acceptance for a dialog that is not on screen');
    assert.deepEqual(shell.declines(), [HANDOFF_A]);
    assert.equal(shell.owner(), HANDOFF_A, 'held until the decline settles');
    shell.deliver(HANDOFF_B);
    assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B], 'B declined as busy meanwhile');

    // No acceptance was ever sent, so even an unconfirmed decline releases it.
    answer(shell.calls[0]);
    await flush();
    assert.equal(shell.owner(), null);
    assert.equal(shell.state.addSession, null);
    assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B], 'no further decline');
  }
});

test('App: a manual dialog that could not be shown is released at once with no transport call', () => {
  const shell = mountAppHandoff();
  shell.failShow = true;
  shell.openManual();
  shell.commit();
  assert.equal(shell.state.addSession, null);
  assert.equal(shell.owner(), null);
  assert.equal(shell.calls.length, 0);
});

test('App: a busy decline that throws or rejects does not disturb the current hand-off', async () => {
  let throwBusy = true;
  const shell = mountAppHandoff({
    makeBridge: (record) => ({
      start: () => () => {},
      settle: (requestId, accepted) => {
        if (!accepted && requestId === HANDOFF_B && throwBusy) throw new Error('settle threw');
        return record(requestId, accepted);
      },
    }),
  });
  shell.deliver(HANDOFF_A);
  shell.commit();
  shell.calls[0].resolve(true);
  await flush();
  assert.doesNotThrow(() => shell.deliver(HANDOFF_B), 'a throwing busy decline is contained');
  throwBusy = false;
  shell.deliver(HANDOFF_C);
  shell.pendingDecline(HANDOFF_C).reject(new Error('transport'));
  await flush();
  assert.equal(shell.dialog.open, true);
  assert.equal(shell.owner(), HANDOFF_A, 'A keeps the dialog');
});

test('App: closing before the acknowledgement was sent declines and holds until settled (no-ack path)', async () => {
  const shell = mountAppHandoff();
  shell.deliver(HANDOFF_A);
  // Cancelled before the commit showed the dialog and sent the acknowledgement.
  shell.cancelButton();
  assert.deepEqual(
    shell.calls.map(({ requestId, accepted }) => [requestId, accepted]),
    [[HANDOFF_A, false]],
    'declined directly',
  );
  // The pending commit neither shows the dialog nor accepts.
  shell.commit();
  assert.equal(shell.dialog.open, false, 'never shown');
  assert.equal(shell.calls.length, 1, 'no acceptance after the dismissal');
  assert.equal(shell.owner(), HANDOFF_A, 'held until the decline settles');

  shell.pendingDecline(HANDOFF_A).resolve(true);
  await flush();
  assert.equal(shell.owner(), null);
  assert.equal(shell.state.addSession, null);
});

test('App: a manually opened dialog closes at once on Escape/Cancel/native close with no transport calls', () => {
  const shell = mountAppHandoff();

  // Escape.
  shell.openManual();
  shell.commit();
  const first = shell.dialog;
  assert.equal(first.open, true);
  const escape = shell.pressEscape();
  assert.equal(escape.defaultPrevented, true, 'cancel is prevented on the manual path too');
  assert.equal(first.open, false, 'closed at once by App');
  assert.equal(shell.state.addSession, null);
  assert.equal(shell.opener.focusCount, 1);
  shell.fireQueuedCloses();
  assert.equal(shell.opener.focusCount, 1, 'its own close event is ignored');

  // Cancel button.
  shell.openManual();
  shell.commit();
  shell.cancelButton();
  assert.equal(shell.state.addSession, null);

  // Closed by the UA (no preventable cancel).
  shell.openManual();
  shell.commit();
  shell.nativeClose();
  assert.notEqual(shell.state.addSession, null, 'not torn down before its close event');
  shell.fireQueuedCloses();
  assert.equal(shell.state.addSession, null);

  assert.equal(shell.calls.length, 0, 'no transport call on the manual path');
});

test('App: a native close the browser did not let App cancel still declines first and holds ownership', async () => {
  const shell = mountAppHandoff();
  shell.deliver(HANDOFF_A);
  shell.commit();
  shell.nativeClose();
  shell.fireQueuedCloses();
  assert.deepEqual(shell.declines(), [HANDOFF_A], 'treated as a dismissal of A');
  assert.equal(shell.owner(), HANDOFF_A, 'ownership held until the decline settles');
  shell.deliver(HANDOFF_B);
  assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B], 'B declined as busy meanwhile');

  shell.pendingDecline(HANDOFF_A).resolve(true);
  await flush();
  assert.equal(shell.owner(), null);
  assert.equal(shell.opener.focusCount, 1);
});

for (const reuseDialog of [false, true]) {
  test(`App: A's failed ack and queued close before B showModal never touch B (${reuseDialog ? 'reused' : 'keyed'} element)`, async () => {
    const shell = mountAppHandoff({ reuseDialog });
    shell.deliver(HANDOFF_A);
    shell.commit();
    const dialogA = shell.dialog;

    // A's acceptance is not confirmed as recorded: uncertain, so App declines
    // A and closes it only once that decline is confirmed.
    shell.calls[0].resolve(false);
    await flush();
    assert.deepEqual(shell.declines(), [HANDOFF_A], 'the uncertain acceptance is declined');
    assert.equal(dialogA.open, true, 'A held until its decline is confirmed');
    assert.equal(shell.owner(), HANDOFF_A);
    shell.pendingDecline(HANDOFF_A).resolve(true);
    await flush();
    assert.equal(dialogA.open, false, 'A closed after its confirmed decline');
    assert.equal(shell.owner(), null);

    // B arrives while A's close event is still queued; B is not shown yet.
    shell.deliver(HANDOFF_B);
    assert.equal(shell.owner(), HANDOFF_B);
    shell.fireQueuedCloses();
    assert.equal(shell.owner(), HANDOFF_B, "A's stale close does not clear B before it mounts");
    assert.equal(shell.state.addSession?.handoff?.requestId, HANDOFF_B);
    assert.deepEqual(shell.declines(), [HANDOFF_A], "A's stale close does not decline B");

    // B mounts, is shown and accepted normally.
    shell.commit();
    assert.equal(shell.dialog.open, true, 'B is shown');
    assert.equal(reuseDialog ? shell.dialog === dialogA : shell.dialog !== dialogA, true);
    assert.deepEqual(shell.accepts(), [HANDOFF_A, HANDOFF_B]);

    // A duplicated close event for A's element, now (B open), is ignored too.
    shell.fireCloseEventOn(dialogA);
    assert.equal(shell.dialog.open, true);
    assert.equal(shell.owner(), HANDOFF_B);
    assert.deepEqual(shell.declines(), [HANDOFF_A]);

    // Dismissing B declines B only.
    shell.pressEscape();
    shell.pendingDecline(HANDOFF_B).resolve(true);
    await flush();
    assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_B]);
    assert.equal(shell.owner(), null);
  });
}

test('App: late answers of a previous session never withdraw or close the next one', async () => {
  const shell = mountAppHandoff();

  // Dialog A: shown, acknowledged (still in flight), dismissed and settled.
  shell.deliver(HANDOFF_A);
  shell.commit();
  const ackA = shell.calls[0];
  shell.pressEscape();
  shell.pendingDecline(HANDOFF_A).resolve(true);
  await flush();
  assert.deepEqual(shell.declines(), [HANDOFF_A]);

  // Dialog B opens and is acknowledged, before A's close event is dispatched.
  shell.deliver(HANDOFF_B);
  shell.commit();
  assert.equal(shell.dialog.open, true);
  assert.equal(shell.owner(), HANDOFF_B);
  shell.fireQueuedCloses();
  assert.equal(shell.owner(), HANDOFF_B, 'B still owns the dialog');
  assert.deepEqual(shell.declines(), [HANDOFF_A], 'B is not declined by a stale close');

  // A's late "not recorded" acknowledgement does not close B.
  ackA.resolve(false);
  await flush();
  assert.equal(shell.dialog.open, true, 'B is still on screen');
  assert.deepEqual(shell.declines(), [HANDOFF_A]);

  // C arrives while B is open: declined as busy, B keeps the dialog.
  shell.deliver(HANDOFF_C);
  assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_C]);
  assert.equal(shell.owner(), HANDOFF_B);

  // Dismissing B declines B only.
  shell.cancelButton();
  shell.pendingDecline(HANDOFF_B).resolve(true);
  await flush();
  assert.deepEqual(shell.declines(), [HANDOFF_A, HANDOFF_C, HANDOFF_B]);
  assert.equal(shell.owner(), null);
});

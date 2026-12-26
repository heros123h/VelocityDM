/**
 * UI-03A RED: structural accessibility regression for AddDownloadWindow.tsx.
 *
 * Run (no extra packages; uses the existing `typescript` devDependency):
 *   node --test src/ui/windows/add-download-accessibility.test.mjs
 *
 * The component source is parsed with the TypeScript compiler API and the JSX
 * tree is inspected statically. This test only checks structure. It does not
 * render anything, so it is NOT evidence of browser or screen-reader behaviour.
 *
 * Checked:
 *   1. The pending ("Checking link…") live region is not inside an element
 *      with aria-busy. Assistive tech may hold back updates under a busy
 *      subtree, so the announcement must sit outside the busy form. The form
 *      itself keeps aria-busy.
 *   2. The URL error message is a live region that is always mounted (its
 *      text may be conditional, the element may not), and the URL input still
 *      points at it through aria-describedby. Text inserted into a live
 *      region that is already in the DOM is announced reliably; a region
 *      mounted together with its text often is not.
 *
 * Expected to FAIL against the current source: the role="status" paragraph
 * is a child of the aria-busy form, and the error <p> is conditionally
 * rendered with no live-region semantics.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const SOURCE_URL = new URL('./AddDownloadWindow.tsx', import.meta.url);
const COMPONENT_NAME = 'AddDownloadWindow';

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function isJsxEl(node) {
  return ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node);
}

function opening(el) {
  return ts.isJsxElement(el) ? el.openingElement : el;
}

function tagName(el) {
  return opening(el).tagName.getText();
}

function attr(el, name) {
  return opening(el).attributes.properties.find(
    (p) => ts.isJsxAttribute(p) && p.name.getText() === name,
  );
}

/**
 * Static attribute value: string, boolean, or undefined when the value is a
 * dynamic expression (or the attribute is absent).
 */
function staticValue(attribute) {
  if (attribute === undefined) return undefined;
  const init = attribute.initializer;
  if (init === undefined) return true; // <x aria-busy />
  if (ts.isStringLiteral(init)) return init.text;
  if (ts.isJsxExpression(init) && init.expression !== undefined) {
    const e = init.expression;
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
    if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
  }
  return undefined;
}

/** aria-busy present and not literally false (a dynamic value counts as busy-capable). */
function isAriaBusy(el) {
  const a = attr(el, 'aria-busy');
  return a !== undefined && staticValue(a) !== false;
}

function isLiveRegion(el) {
  const role = staticValue(attr(el, 'role'));
  const live = staticValue(attr(el, 'aria-live'));
  if (live === 'off') return false;
  return (
    role === 'status' ||
    role === 'alert' ||
    role === 'log' ||
    live === 'polite' ||
    live === 'assertive'
  );
}

function jsxAncestors(node) {
  const out = [];
  for (let p = node.parent; p !== undefined; p = p.parent) {
    if (isJsxEl(p)) out.push(p);
  }
  return out;
}

function subtreeHas(node, predicate) {
  let found = false;
  walk(node, (n) => {
    if (!found && predicate(n)) found = true;
  });
  return found;
}

function describe(el) {
  const id = attr(el, 'id');
  return id === undefined ? `<${tagName(el)}>` : `<${tagName(el)} id=${id.initializer?.getText()}>`;
}

// ---------------------------------------------------------------------------
// Source loading
// ---------------------------------------------------------------------------

function loadComponent() {
  const text = readFileSync(SOURCE_URL, 'utf8');
  const sf = ts.createSourceFile(
    'AddDownloadWindow.tsx',
    text,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    ts.ScriptKind.TSX,
  );
  const fn = sf.statements.find(
    (s) => ts.isFunctionDeclaration(s) && s.name?.text === COMPONENT_NAME,
  );
  assert.ok(fn?.body, `expected a function declaration named ${COMPONENT_NAME}`);

  const elements = [];
  const locals = new Map(); // const name -> initializer
  walk(fn.body, (n) => {
    if (isJsxEl(n)) elements.push(n);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      locals.set(n.name.text, n.initializer);
    }
  });
  return { fn, elements, locals };
}

/** Identifier names referenced by `expr`, following local const initializers. */
function referencedNames(expr, locals, seen = new Set()) {
  walk(expr, (n) => {
    if (!ts.isIdentifier(n) || seen.has(n.text)) return;
    seen.add(n.text);
    const init = locals.get(n.text);
    if (init !== undefined) referencedNames(init, locals, seen);
  });
  return seen;
}

// ---------------------------------------------------------------------------
// Test
// ---------------------------------------------------------------------------

test('pending announcement outside busy form', () => {
  const { fn, elements, locals } = loadComponent();
  const problems = [];

  // --- 1. Pending live region vs. the aria-busy form -----------------------

  const forms = elements.filter((el) => tagName(el) === 'form');
  assert.equal(forms.length, 1, 'expected exactly one <form> in AddDownloadWindow');
  const form = forms[0];

  if (!isAriaBusy(form)) {
    problems.push(
      'the <form> no longer exposes aria-busy; keep the busy state and move the announcement instead',
    );
  }

  // The pending region is the live region that renders the probe status text.
  const rendersPendingText = (n) =>
    (ts.isIdentifier(n) && n.text === 'statusText') ||
    (ts.isPropertyAccessExpression(n) && n.name.text === 'probing');
  const pendingRegions = elements.filter(
    (el) => isLiveRegion(el) && subtreeHas(el, rendersPendingText),
  );

  if (pendingRegions.length === 0) {
    problems.push('no live region (role="status"/aria-live) renders the pending probe status');
  }
  for (const region of pendingRegions) {
    const busyAncestors = jsxAncestors(region).filter(isAriaBusy);
    if (busyAncestors.length > 0) {
      problems.push(
        `pending live region ${describe(region)} is inside aria-busy ` +
          busyAncestors.map((a) => `<${tagName(a)}>`).join(', ') +
          '; it must be outside the busy form',
      );
    }
  }

  // --- 2. Mounted error live region linked from the input ------------------

  const isErrorCopy = (n) =>
    ts.isPropertyAccessExpression(n) &&
    n.name.text === 'errors' &&
    n.expression.getText() === 'copy';

  let errorCopyNode;
  walk(fn.body, (n) => {
    if (errorCopyNode === undefined && isErrorCopy(n)) errorCopyNode = n;
  });
  assert.ok(errorCopyNode, 'expected the component to render copy.errors[...]');

  const errorEl = jsxAncestors(errorCopyNode).find((el) => attr(el, 'id') !== undefined);
  if (errorEl === undefined) {
    problems.push('the URL error text has no ancestor element with an id');
  } else {
    if (!isLiveRegion(errorEl)) {
      problems.push(
        `error element ${describe(errorEl)} is not a live region (role="alert"/"status" or aria-live)`,
      );
    }

    // Always mounted: no {…} expression container (&&, ?:, map) between the
    // error element and the component's return.
    for (let p = errorEl.parent; p !== undefined && p !== fn; p = p.parent) {
      if (ts.isJsxExpression(p)) {
        problems.push(
          `error element ${describe(errorEl)} is conditionally rendered (inside {${p.expression?.getText().slice(0, 40)}…}); ` +
            'the live region must stay mounted and only its text may change',
        );
        break;
      }
    }

    const idInit = attr(errorEl, 'id').initializer;
    const idExpr = idInit && ts.isJsxExpression(idInit) ? idInit.expression : undefined;
    if (idExpr === undefined || !ts.isIdentifier(idExpr)) {
      problems.push(`error element ${describe(errorEl)} should take its id from a useId() const`);
    } else {
      const inputs = elements.filter((el) => tagName(el) === 'input');
      assert.equal(inputs.length, 1, 'expected exactly one <input> in AddDownloadWindow');
      const describedBy = attr(inputs[0], 'aria-describedby');
      const dbExpr =
        describedBy?.initializer && ts.isJsxExpression(describedBy.initializer)
          ? describedBy.initializer.expression
          : undefined;
      if (dbExpr === undefined || !referencedNames(dbExpr, locals).has(idExpr.text)) {
        problems.push(
          `URL <input> aria-describedby no longer references the error id (${idExpr.text})`,
        );
      }
    }
  }

  assert.deepEqual(problems, [], 'AddDownloadWindow accessibility structure');
});

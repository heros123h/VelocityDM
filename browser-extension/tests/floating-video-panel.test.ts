import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FLOATING_VIDEO_PANEL_LABEL,
  FLOATING_VIDEO_PANEL_MAX_CANDIDATES,
  mountFloatingVideoPanel,
  type PanelDocumentLike,
  type PanelElementLike,
  type PanelShadowRootLike,
} from '../utils/floating-video-panel.ts';

const closedShadowRoots = new WeakMap<FakeElement, FakeShadowRoot>();

class FakeShadowRoot implements PanelShadowRootLike {
  readonly mode: 'open' | 'closed';
  readonly host: FakeElement;
  readonly children: FakeElement[] = [];

  constructor(host: FakeElement, mode: 'open' | 'closed') {
    this.host = host;
    this.mode = mode;
  }

  set innerHTML(_value: string) {
    throw new Error('Untrusted ShadowRoot.innerHTML assignment is forbidden');
  }

  appendChild(child: PanelElementLike): PanelElementLike {
    const fakeChild = asFakeElement(child);
    detachFromParent(fakeChild);
    fakeChild.parentNode = this;
    this.children.push(fakeChild);
    return fakeChild;
  }

  removeChild(child: PanelElementLike): PanelElementLike {
    const fakeChild = asFakeElement(child);
    const index = this.children.indexOf(fakeChild);
    if (index === -1) {
      throw new Error('Child node not found in shadow root');
    }
    this.children.splice(index, 1);
    fakeChild.parentNode = null;
    return fakeChild;
  }
}

class FakeElement implements PanelElementLike {
  readonly tagName: string;
  readonly ownerDocument: FakeDocument;
  readonly children: FakeElement[] = [];
  parentNode: FakeElement | FakeShadowRoot | null = null;
  shadowRoot: PanelShadowRootLike | null = null;
  shadowInit: { mode: 'open' | 'closed' } | null = null;

  private ownText = '';
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  get textContent(): string | null {
    if (this.children.length === 0) {
      return this.ownText;
    }
    return (
      this.ownText +
      this.children.map((child) => child.textContent ?? '').join('')
    );
  }

  set textContent(value: string | null) {
    for (const child of this.children) {
      child.parentNode = null;
    }
    this.children.length = 0;
    this.ownText = value === null ? '' : String(value);
  }

  set innerHTML(_value: string) {
    throw new Error('Untrusted Element.innerHTML assignment is forbidden');
  }

  set outerHTML(_value: string) {
    throw new Error('Untrusted Element.outerHTML assignment is forbidden');
  }

  insertAdjacentHTML(_position: string, _html: string): void {
    throw new Error('Untrusted Element.insertAdjacentHTML is forbidden');
  }

  appendChild(child: PanelElementLike): PanelElementLike {
    const fakeChild = asFakeElement(child);
    detachFromParent(fakeChild);
    fakeChild.parentNode = this;
    this.children.push(fakeChild);
    return fakeChild;
  }

  removeChild(child: PanelElementLike): PanelElementLike {
    const fakeChild = asFakeElement(child);
    const index = this.children.indexOf(fakeChild);
    if (index === -1) {
      throw new Error('Child node not found in element');
    }
    this.children.splice(index, 1);
    fakeChild.parentNode = null;
    return fakeChild;
  }

  remove(): void {
    if (this.parentNode !== null) {
      this.parentNode.removeChild(this);
    }
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name.toLowerCase(), String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  getAttributeNames(): string[] {
    return [...this.attributes.keys()];
  }

  addEventListener(type: string, listener: () => void): void {
    let bucket = this.listeners.get(type);
    if (bucket === undefined) {
      bucket = new Set<() => void>();
      this.listeners.set(type, bucket);
    }
    bucket.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    const bucket = this.listeners.get(type);
    if (bucket !== undefined) {
      bucket.delete(listener);
    }
  }

  dispatchClick(): void {
    const bucket = this.listeners.get('click');
    if (bucket === undefined) {
      return;
    }
    for (const listener of [...bucket]) {
      listener();
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  attachShadow(init: { mode: 'open' | 'closed' }): PanelShadowRootLike {
    if (this.shadowInit !== null) {
      throw new Error('Shadow root already attached');
    }
    this.shadowInit = { mode: init.mode };
    const root = new FakeShadowRoot(this, init.mode);
    if (init.mode === 'open') {
      this.shadowRoot = root;
    } else {
      this.shadowRoot = null;
      closedShadowRoots.set(this, root);
    }
    return root;
  }
}

class FakeDocument implements PanelDocumentLike {
  readonly createdElements: FakeElement[] = [];

  createElement(tagName: string): FakeElement {
    const element = new FakeElement(tagName, this);
    this.createdElements.push(element);
    return element;
  }
}

function asFakeElement(node: PanelElementLike): FakeElement {
  if (!(node instanceof FakeElement)) {
    throw new TypeError('Expected FakeElement instance');
  }
  return node;
}

function detachFromParent(element: FakeElement): void {
  if (element.parentNode !== null) {
    element.parentNode.removeChild(element);
  }
}

function createFakeEnvironment(): {
  doc: FakeDocument;
  container: FakeElement;
} {
  const doc = new FakeDocument();
  const container = new FakeElement('div', doc);
  return { doc, container };
}

function getClosedShadowRoot(host: FakeElement): FakeShadowRoot {
  const shadow = closedShadowRoots.get(host);
  assert.ok(shadow !== undefined, 'Expected a closed shadow root on host');
  return shadow;
}

function collectElements(root: FakeShadowRoot | FakeElement): FakeElement[] {
  const result: FakeElement[] = [];
  const stack: FakeElement[] = [...root.children].reverse();
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) {
      continue;
    }
    result.push(current);
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      const child = current.children[i];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }
  return result;
}

function findDismissButton(shadow: FakeShadowRoot): FakeElement {
  const buttons = collectElements(shadow).filter(
    (element) => element.tagName === 'BUTTON',
  );
  assert.equal(
    buttons.length,
    1,
    'Expected exactly one local dismiss button while unwired',
  );
  const button = buttons[0];
  assert.ok(button !== undefined);
  return button;
}

test('does not mount an overlay unless called', () => {
  const { doc, container } = createFakeEnvironment();
  const sibling = new FakeElement('p', doc);
  sibling.textContent = 'existing content';
  container.appendChild(sibling);

  assert.equal(container.children.length, 1);
  assert.equal(doc.createdElements.length, 0);

  const cleanup = mountFloatingVideoPanel({
    container,
    candidateCount: 1,
  });

  assert.equal(typeof cleanup, 'function');
  assert.equal(
    container.children.length,
    2,
    'Expected explicit mount call to append one host into container',
  );

  cleanup();
  assert.equal(container.children.length, 1);
  assert.equal(container.children[0], sibling);
});

test('mounts a closed shadow panel', () => {
  const { container } = createFakeEnvironment();

  const cleanup = mountFloatingVideoPanel({
    container,
    candidateCount: 3,
  });

  assert.equal(typeof cleanup, 'function');
  assert.equal(container.children.length, 1);

  const host = container.children[0];
  assert.ok(host !== undefined);
  assert.equal(
    host.shadowRoot,
    null,
    'Closed shadow root must not be exposed on host.shadowRoot',
  );
  assert.deepEqual(host.shadowInit, { mode: 'closed' });
  assert.equal(
    host.children.length,
    0,
    'Panel UI must live inside closed Shadow DOM, not light DOM',
  );

  const shadow = getClosedShadowRoot(host);
  assert.equal(shadow.mode, 'closed');

  const elements = collectElements(shadow);
  const region = elements.find(
    (element) => element.getAttribute('role') === 'region',
  );
  assert.ok(region !== undefined, 'Expected accessible role="region" panel');
  assert.equal(
    region.getAttribute('aria-label'),
    FLOATING_VIDEO_PANEL_LABEL,
  );

  const status = elements.find(
    (element) => element.getAttribute('role') === 'status',
  );
  assert.ok(status !== undefined, 'Expected accessible role="status" element');
  assert.equal(status.getAttribute('aria-live'), 'polite');
  assert.match(status.textContent ?? '', /\b3\b/);

  cleanup();
  assert.equal(container.children.length, 0);
});

test('exposes fixed accessible label and status without download or playback controls', () => {
  const { container } = createFakeEnvironment();

  const cleanup = mountFloatingVideoPanel({
    container,
    candidateCount: 2,
  });

  assert.equal(container.children.length, 1);
  const host = container.children[0];
  assert.ok(host !== undefined);
  const shadow = getClosedShadowRoot(host);
  const elements = collectElements(shadow);

  const forbiddenTags = new Set([
    'A',
    'AUDIO',
    'EMBED',
    'FORM',
    'IFRAME',
    'INPUT',
    'OBJECT',
    'SCRIPT',
    'SELECT',
    'VIDEO',
  ]);
  for (const element of [host, ...elements]) {
    assert.equal(
      forbiddenTags.has(element.tagName),
      false,
      `Unexpected tag <${element.tagName.toLowerCase()}> in unwired panel`,
    );
    for (const attr of element.getAttributeNames()) {
      assert.equal(
        attr === 'href' ||
          attr === 'download' ||
          attr === 'src' ||
          attr.startsWith('on'),
        false,
        `Forbidden attribute "${attr}" in unwired panel`,
      );
    }
  }

  const dismissButton = findDismissButton(shadow);
  assert.equal(dismissButton.getAttribute('type'), 'button');
  const dismissLabel = `${dismissButton.getAttribute('aria-label') ?? ''} ${dismissButton.textContent ?? ''}`;
  assert.match(dismissLabel, /dismiss/i);
  assert.doesNotMatch(dismissLabel, /download|play/i);

  const status = elements.find(
    (element) => element.getAttribute('role') === 'status',
  );
  assert.ok(status !== undefined);
  assert.doesNotMatch(status.textContent ?? '', /download now|play video/i);

  cleanup();
});

test('bounds synthetic candidate count and prevents untrusted markup', () => {
  const cases: Array<{
    input: number;
    expectedCount: number;
    forbiddenFragments: string[];
  }> = [
    { input: 0, expectedCount: 0, forbiddenFragments: [] },
    { input: 1, expectedCount: 1, forbiddenFragments: [] },
    {
      input: FLOATING_VIDEO_PANEL_MAX_CANDIDATES,
      expectedCount: FLOATING_VIDEO_PANEL_MAX_CANDIDATES,
      forbiddenFragments: [],
    },
    {
      input: FLOATING_VIDEO_PANEL_MAX_CANDIDATES + 500,
      expectedCount: FLOATING_VIDEO_PANEL_MAX_CANDIDATES,
      forbiddenFragments: [String(FLOATING_VIDEO_PANEL_MAX_CANDIDATES + 500)],
    },
    { input: -7, expectedCount: 0, forbiddenFragments: ['-7'] },
    { input: 3.9, expectedCount: 3, forbiddenFragments: ['3.9'] },
    { input: Number.NaN, expectedCount: 0, forbiddenFragments: ['NaN'] },
    {
      input: Number.POSITIVE_INFINITY,
      expectedCount: 0,
      forbiddenFragments: ['Infinity'],
    },
    {
      input: '<img src=x onerror=alert(1)>' as unknown as number,
      expectedCount: 0,
      forbiddenFragments: ['<img', 'onerror', 'alert(1)'],
    },
  ];

  for (const testCase of cases) {
    const { container } = createFakeEnvironment();
    const cleanup = mountFloatingVideoPanel({
      container,
      candidateCount: testCase.input,
    });

    assert.equal(container.children.length, 1);
    const host = container.children[0];
    assert.ok(host !== undefined);
    const shadow = getClosedShadowRoot(host);
    const elements = collectElements(shadow);
    const status = elements.find(
      (element) => element.getAttribute('role') === 'status',
    );
    assert.ok(status !== undefined);

    const statusText = status.textContent ?? '';
    assert.match(
      statusText,
      new RegExp(`\\b${testCase.expectedCount}\\b`),
      `Expected bounded count ${testCase.expectedCount} in "${statusText}"`,
    );

    const allText = elements.map((element) => element.textContent ?? '').join(' ');
    for (const forbidden of testCase.forbiddenFragments) {
      assert.equal(
        allText.includes(forbidden),
        false,
        `Unexpected raw fragment "${forbidden}" rendered in panel`,
      );
    }

    cleanup();
    assert.equal(container.children.length, 0);
  }
});

test('dismisses locally and handles repeated dismiss safely', () => {
  const { doc, container } = createFakeEnvironment();
  const sibling = new FakeElement('section', doc);
  sibling.textContent = 'caller-owned sibling';
  container.appendChild(sibling);

  const cleanup = mountFloatingVideoPanel({
    container,
    candidateCount: 2,
  });

  assert.equal(container.children.length, 2);
  const host = container.children[1];
  assert.ok(host !== undefined);
  const shadow = getClosedShadowRoot(host);
  const dismissButton = findDismissButton(shadow);

  assert.equal(dismissButton.listenerCount('click'), 1);

  dismissButton.dispatchClick();
  assert.equal(container.children.length, 1);
  assert.equal(container.children[0], sibling);
  assert.equal(
    dismissButton.listenerCount('click'),
    0,
    'Dismiss should detach its click listener',
  );

  assert.doesNotThrow(() => {
    dismissButton.dispatchClick();
    dismissButton.dispatchClick();
  });
  assert.equal(container.children.length, 1);
  assert.equal(container.children[0], sibling);

  assert.doesNotThrow(() => {
    cleanup();
  });
  assert.equal(container.children.length, 1);
  assert.equal(container.children[0], sibling);
});

test('cleanup removes the mounted panel and is idempotent across repeats', () => {
  const { doc, container } = createFakeEnvironment();
  const sibling = new FakeElement('div', doc);
  sibling.textContent = 'caller-owned sibling';
  container.appendChild(sibling);

  const cleanup = mountFloatingVideoPanel({
    container,
    candidateCount: 4,
  });

  assert.equal(container.children.length, 2);
  const host = container.children[1];
  assert.ok(host !== undefined);
  const shadow = getClosedShadowRoot(host);
  const dismissButton = findDismissButton(shadow);

  cleanup();
  assert.equal(container.children.length, 1);
  assert.equal(container.children[0], sibling);
  assert.equal(
    dismissButton.listenerCount('click'),
    0,
    'Cleanup should detach the dismiss click listener',
  );

  assert.doesNotThrow(() => {
    cleanup();
    cleanup();
    dismissButton.dispatchClick();
  });
  assert.equal(container.children.length, 1);
  assert.equal(container.children[0], sibling);
});

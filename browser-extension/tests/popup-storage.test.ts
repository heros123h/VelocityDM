import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { setImmediate as yieldEventLoop } from 'node:timers/promises';

import type {
  initPopup as InitPopupFn,
  OPT_IN_MESSAGES as OptInMessagesType,
  OptInStorage,
} from '../entrypoints/popup/main.ts';
import { OPT_IN_STORAGE_KEY } from '../utils/settings.ts';

const popupMainUrl = new URL('../entrypoints/popup/main.ts', import.meta.url).href;
const wxtBrowserStubUrl =
  'data:text/javascript,export%20const%20browser%3Dundefined%3B';

function isPopupMainParent(parentURL: string | undefined): boolean {
  return (
    parentURL === popupMainUrl ||
    (typeof parentURL === 'string' && parentURL.endsWith('/entrypoints/popup/main.ts'))
  );
}

interface PopupModule {
  readonly initPopup: typeof InitPopupFn;
  readonly OPT_IN_MESSAGES: typeof OptInMessagesType;
}

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'wxt/browser' && isPopupMainParent(context.parentURL)) {
      return {
        url: wxtBrowserStubUrl,
        format: 'module',
        shortCircuit: true,
      };
    }
    if (
      isPopupMainParent(context.parentURL) &&
      specifier.startsWith('../../utils/') &&
      !specifier.endsWith('.ts')
    ) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === wxtBrowserStubUrl) {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export const browser = undefined;\n',
      };
    }
    return nextLoad(url, context);
  },
});

let initPopup: typeof InitPopupFn;
let OPT_IN_MESSAGES: typeof OptInMessagesType;

try {
  const popupModule = (await import(popupMainUrl)) as PopupModule;
  initPopup = popupModule.initPopup;
  OPT_IN_MESSAGES = popupModule.OPT_IN_MESSAGES;
} finally {
  hooks.deregister();
}

interface FakeEvent {
  type: string;
  key?: string;
}

type EventListenerFn = (event: FakeEvent) => void;

class FakeClassList {
  readonly #tokens = new Set<string>();

  toggle(token: string, force?: boolean): boolean {
    if (force === true) {
      this.#tokens.add(token);
      return true;
    }
    if (force === false) {
      this.#tokens.delete(token);
      return false;
    }
    if (this.#tokens.has(token)) {
      this.#tokens.delete(token);
      return false;
    }
    this.#tokens.add(token);
    return true;
  }

  contains(token: string): boolean {
    return this.#tokens.has(token);
  }
}

class FakeElement {
  textContent = '';
  readonly classList = new FakeClassList();
  readonly #listeners = new Map<string, Set<EventListenerFn>>();

  addEventListener(type: string, listener: EventListenerFn): void {
    let listeners = this.#listeners.get(type);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(type, listeners);
    }
    listeners.add(listener);
  }

  dispatchEvent(event: FakeEvent): void {
    const listeners = this.#listeners.get(event.type);
    if (!listeners) {
      return;
    }
    for (const listener of listeners) {
      listener(event);
    }
  }
}

class FakeCheckboxElement extends FakeElement {
  checked = false;
  disabled = false;
}

class FakeDocument {
  readonly #elements: ReadonlyMap<string, FakeElement>;
  readonly #listeners = new Map<string, Set<EventListenerFn>>();

  constructor(elements: ReadonlyMap<string, FakeElement>) {
    this.#elements = elements;
  }

  getElementById(id: string): FakeElement | null {
    return this.#elements.get(id) ?? null;
  }

  addEventListener(type: string, listener: EventListenerFn): void {
    let listeners = this.#listeners.get(type);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(type, listeners);
    }
    listeners.add(listener);
  }

  dispatchEvent(event: FakeEvent): void {
    const listeners = this.#listeners.get(event.type);
    if (!listeners) {
      return;
    }
    for (const listener of listeners) {
      listener(event);
    }
  }
}

interface PopupDomHarness {
  readonly document: Document;
  readonly window: Window;
  readonly heading: FakeElement;
  readonly detail: FakeElement;
  readonly closeButton: FakeElement;
  readonly checkbox: FakeCheckboxElement;
  readonly status: FakeElement;
  readonly getCloseCount: () => number;
}

function createPopupDom(): PopupDomHarness {
  const heading = new FakeElement();
  const detail = new FakeElement();
  const closeButton = new FakeElement();
  const checkbox = new FakeCheckboxElement();
  const status = new FakeElement();

  const elements = new Map<string, FakeElement>([
    ['status-heading', heading],
    ['status-detail', detail],
    ['close-popup', closeButton],
    ['opt-in-checkbox', checkbox],
    ['opt-in-status', status],
  ]);

  let closeCount = 0;
  const doc = new FakeDocument(elements);
  const win = {
    close() {
      closeCount += 1;
    },
  };

  return {
    document: doc as unknown as Document,
    window: win as unknown as Window,
    heading,
    detail,
    closeButton,
    checkbox,
    status,
    getCloseCount: () => closeCount,
  };
}

interface DeferredWrite {
  readonly items: Record<string, unknown>;
  complete(): void;
  fail(error: Error): void;
}

interface FakeStorageOptions {
  readonly initial?: Record<string, unknown>;
  readonly deferWrites?: boolean;
  readonly readError?: Error;
  readonly writeError?: Error;
}

interface FakeOptInStorage extends OptInStorage {
  readonly pendingWrites: DeferredWrite[];
  snapshot(): Record<string, unknown>;
}

function createFakeStorage(options: FakeStorageOptions = {}): FakeOptInStorage {
  const store: Record<string, unknown> = { ...(options.initial ?? {}) };
  const pendingWrites: DeferredWrite[] = [];

  return {
    pendingWrites,
    snapshot() {
      return { ...store };
    },
    async get(key: string): Promise<Record<string, unknown>> {
      if (options.readError) {
        throw options.readError;
      }
      if (Object.prototype.hasOwnProperty.call(store, key)) {
        return { [key]: store[key] };
      }
      return {};
    },
    set(items: Record<string, unknown>): Promise<void> {
      const copy: Record<string, unknown> = { ...items };

      if (options.deferWrites) {
        return new Promise<void>((resolve, reject) => {
          let settled = false;
          pendingWrites.push({
            items: copy,
            complete() {
              if (settled) {
                return;
              }
              settled = true;
              Object.assign(store, copy);
              resolve();
            },
            fail(error: Error) {
              if (settled) {
                return;
              }
              settled = true;
              reject(error);
            },
          });
        });
      }

      if (options.writeError) {
        return Promise.reject(options.writeError);
      }

      Object.assign(store, copy);
      return Promise.resolve();
    },
  };
}

test('rapid on then off: latest intent persists when storage writes complete out of order', async () => {
  const storage = createFakeStorage({ deferWrites: true });
  const popup = createPopupDom();

  await initPopup(popup.document, popup.window, storage);
  assert.equal(popup.checkbox.checked, false);
  assert.equal(popup.checkbox.disabled, false);

  popup.checkbox.checked = true;
  popup.checkbox.dispatchEvent({ type: 'change' });
  popup.checkbox.checked = false;
  popup.checkbox.dispatchEvent({ type: 'change' });

  await yieldEventLoop();

  const maxDrainSteps = 20;
  let drainSteps = 0;
  while (storage.pendingWrites.length > 0) {
    drainSteps += 1;
    assert.ok(
      drainSteps <= maxDrainSteps,
      `Exceeded ${maxDrainSteps} deferred storage write completions`,
    );
    // Complete the newest pending write first so concurrent writes finish in
    // invocation-independent (reverse) order, while serialized or coalesced
    // implementations with a single in-flight write still drain without deadlock.
    const nextWrite = storage.pendingWrites.pop();
    if (nextWrite) {
      nextWrite.complete();
    }
    await yieldEventLoop();
  }

  const reopened = createPopupDom();
  await initPopup(reopened.document, reopened.window, storage);

  const persisted = storage.snapshot();
  assert.equal(
    persisted[OPT_IN_STORAGE_KEY] ?? false,
    false,
    'expected persisted opt-in value to reflect latest intent (off)',
  );
  assert.equal(
    reopened.checkbox.checked,
    false,
    'expected fresh initPopup to read latest intent (off)',
  );
  assert.equal(reopened.checkbox.disabled, false);
  assert.equal(reopened.status.textContent, OPT_IN_MESSAGES.off);
});

test('saving opt-in on persists and restores when popup reopens', async () => {
  const storage = createFakeStorage();
  const popup = createPopupDom();

  await initPopup(popup.document, popup.window, storage);
  assert.equal(popup.checkbox.checked, false);
  assert.equal(popup.checkbox.disabled, false);
  assert.equal(popup.status.textContent, OPT_IN_MESSAGES.off);

  popup.checkbox.checked = true;
  popup.checkbox.dispatchEvent({ type: 'change' });
  await yieldEventLoop();

  assert.equal(popup.checkbox.checked, true);
  assert.equal(popup.checkbox.disabled, false);
  assert.equal(popup.status.textContent, OPT_IN_MESSAGES.on);
  assert.equal(popup.status.classList.contains('setting-status--error'), false);
  assert.equal(storage.snapshot()[OPT_IN_STORAGE_KEY], true);

  const reopened = createPopupDom();
  await initPopup(reopened.document, reopened.window, storage);

  assert.equal(reopened.checkbox.checked, true);
  assert.equal(reopened.checkbox.disabled, false);
  assert.equal(reopened.status.textContent, OPT_IN_MESSAGES.on);
  assert.equal(reopened.status.classList.contains('setting-status--error'), false);
});

test('storage read failure leaves checkbox off and disabled', async () => {
  const storage = createFakeStorage({
    readError: new Error('Simulated storage read failure'),
  });
  const popup = createPopupDom();
  popup.checkbox.checked = true;
  popup.checkbox.disabled = false;

  await initPopup(popup.document, popup.window, storage);

  assert.equal(popup.checkbox.checked, false);
  assert.equal(popup.checkbox.disabled, true);
  assert.equal(popup.status.textContent, OPT_IN_MESSAGES.readError);
  assert.equal(popup.status.classList.contains('setting-status--error'), true);
});

test('storage write failure leaves checkbox off and disabled', async () => {
  const storage = createFakeStorage({
    writeError: new Error('Simulated storage write failure'),
  });
  const popup = createPopupDom();

  await initPopup(popup.document, popup.window, storage);
  assert.equal(popup.checkbox.checked, false);
  assert.equal(popup.checkbox.disabled, false);

  popup.checkbox.checked = true;
  popup.checkbox.dispatchEvent({ type: 'change' });
  await yieldEventLoop();

  assert.equal(popup.checkbox.checked, false);
  assert.equal(popup.checkbox.disabled, true);
  assert.equal(popup.status.textContent, OPT_IN_MESSAGES.writeError);
  assert.equal(popup.status.classList.contains('setting-status--error'), true);
});

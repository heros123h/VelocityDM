/**
 * UI-04 RED tests for computeProgressPercent (ProgressWindow, SPEC 4.2 / 5.2).
 *
 * Run natively with no npm packages (Node 26 type stripping):
 *   node --test src/ui/windows/progress-model.test.ts
 *
 * Same loading pattern as UI-03 (add-download-model.test.ts): the root tsconfig
 * (moduleResolution "Bundler", no allowImportingTsExtensions, no @types/node)
 * would reject static imports of './progress-model.ts' and 'node:test', while
 * Node needs the explicit `.ts` extension. So all three modules are loaded via
 * dynamic import with non-literal specifiers, and the model's real types come
 * back through the type-only `typeof import('./progress-model')`.
 */

// Without static imports this file needs an explicit export so tsc treats it as a
// module, which top-level await requires.
export {};

type NodeTest = (name: string, fn: () => void | Promise<void>) => unknown;

interface StrictAssert {
  strictEqual(actual: unknown, expected: unknown, message?: string): void;
}

const NODE_TEST_SPECIFIER: string = 'node:test';
const NODE_ASSERT_SPECIFIER: string = 'node:assert/strict';
const MODEL_SPECIFIER: string = new URL('./progress-model.ts', import.meta.url).href;

const { test } = (await import(NODE_TEST_SPECIFIER)) as { test: NodeTest };
const assert = (await import(NODE_ASSERT_SPECIFIER)) as StrictAssert;
const { computeProgressPercent } = (await import(MODEL_SPECIFIER)) as typeof import('./progress-model');

const MIB = 1_048_576;

function expectPercent(received: number, total: number | null, expected: number): void {
  assert.strictEqual(
    computeProgressPercent(received, total),
    expected,
    `expected ${String(received)} / ${String(total)} to be ${String(expected)}%`,
  );
}

function expectNull(received: number, total: number | null): void {
  assert.strictEqual(
    computeProgressPercent(received, total),
    null,
    `expected ${String(received)} / ${String(total)} to have no percentage`,
  );
}

// ---------------------------------------------------------------------------
// Known total
// ---------------------------------------------------------------------------

test('computes known transfer progress', () => {
  expectPercent(50, 200, 25);
  expectPercent(1, 2, 50);
  expectPercent(3, 4, 75);
  // Not rounded to a whole number.
  expectPercent(1, 8, 12.5);
  // 256 MiB of the 512 MiB QA-01 test file.
  expectPercent(256 * MIB, 512 * MIB, 50);
});

test('returns 0 when nothing has been received yet', () => {
  expectPercent(0, 1, 0);
  expectPercent(0, 512 * MIB, 0);
});

test('returns 100 when received equals total', () => {
  expectPercent(1, 1, 100);
  expectPercent(512 * MIB, 512 * MIB, 100);
});

test('caps at 100 when received exceeds total', () => {
  expectPercent(201, 200, 100);
  expectPercent(2 * MIB, MIB, 100);
  expectPercent(Number.MAX_SAFE_INTEGER, 1, 100);
});

// ---------------------------------------------------------------------------
// No percentage
// ---------------------------------------------------------------------------

test('returns null when total is unknown', () => {
  expectNull(0, null);
  expectNull(MIB, null);
});

test('returns null when total is zero', () => {
  expectNull(0, 0);
  expectNull(10, 0);
  expectNull(0, -0);
});

test('returns null when total is invalid', () => {
  for (const total of [-1, -MIB, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expectNull(0, total);
    expectNull(10, total);
  }
});

test('returns null when received is negative', () => {
  expectNull(-1, 200);
  expectNull(-MIB, 512 * MIB);
});

test('returns null when received is invalid', () => {
  for (const received of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expectNull(received, 200);
    expectNull(received, null);
  }
});

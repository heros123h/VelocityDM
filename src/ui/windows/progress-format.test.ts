/**
 * UI-04A RED tests for formatPercent (ProgressWindow, SPEC 4.2 / 5.2).
 *
 * Codex finding: a transfer that is still short of its total can display
 * "100%". With received = 9,999,999,999,999 of 10,000,000,000,000 bytes,
 * computeProgressPercent is below 100, yet the `+ 1e-9` nudge in the
 * floor-to-one-decimal step carries it over to 100.
 *
 * Run natively with no npm packages (Node 26 type stripping):
 *   node --test src/ui/windows/progress-format.test.ts
 *
 * Same loading pattern as progress-model.test.ts: the root tsconfig
 * (moduleResolution "Bundler", no allowImportingTsExtensions, no @types/node)
 * would reject static imports of './progress-model.ts' and 'node:*', while
 * Node needs the explicit `.ts` extension. So every module is loaded via
 * dynamic import with non-literal specifiers, and the model's real types come
 * back through the type-only `typeof import('./progress-model')`.
 */

// Without static imports this file needs an explicit export so tsc treats it as a
// module, which top-level await requires.
export {};

type NodeTest = (name: string, fn: () => void | Promise<void>) => unknown;

interface StrictAssert {
  strictEqual(actual: unknown, expected: unknown, message?: string): void;
  notStrictEqual(actual: unknown, expected: unknown, message?: string): void;
  ok(value: unknown, message?: string): void;
  match(value: string, regExp: RegExp, message?: string): void;
  doesNotMatch(value: string, regExp: RegExp, message?: string): void;
}

interface NodeFsPromises {
  readFile(path: URL, encoding: 'utf8'): Promise<string>;
}

const NODE_TEST_SPECIFIER: string = 'node:test';
const NODE_ASSERT_SPECIFIER: string = 'node:assert/strict';
const NODE_FS_SPECIFIER: string = 'node:fs/promises';
const MODEL_SPECIFIER: string = new URL('./progress-model.ts', import.meta.url).href;
const WINDOW_SOURCE_URL = new URL('./ProgressWindow.tsx', import.meta.url);

const { test } = (await import(NODE_TEST_SPECIFIER)) as { test: NodeTest };
const assert = (await import(NODE_ASSERT_SPECIFIER)) as StrictAssert;
const { readFile } = (await import(NODE_FS_SPECIFIER)) as NodeFsPromises;
const { computeProgressPercent, formatPercent } = (await import(
  MODEL_SPECIFIER
)) as typeof import('./progress-model');

/** The app's locales (`Locale` in src/ui/i18n). */
const LOCALES = ['en', 'vi'] as const;

const MIB = 1_048_576;

/** Reference percent text, built straight from Intl so it does not depend on formatPercent. */
function intlPercent(fraction: number, locale: string): string {
  return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(
    fraction,
  );
}

/** Display for a transfer exactly as the Progress window derives it. */
function displayFor(received: number, total: number, locale: string): string {
  const percent = computeProgressPercent(received, total);
  if (percent === null) {
    throw new Error(`expected ${String(received)} / ${String(total)} to have a percentage`);
  }
  return formatPercent(percent, locale);
}

// ---------------------------------------------------------------------------
// Regression (Codex finding)
// ---------------------------------------------------------------------------

test('incomplete transfer never displays 100', () => {
  const total = 10_000_000_000_000;
  const received = 9_999_999_999_999;

  // Precondition: the model itself still reports the transfer as incomplete,
  // so this test can never pass vacuously.
  const percent = computeProgressPercent(received, total);
  assert.ok(
    percent !== null && percent < 100,
    `expected computeProgressPercent(${String(received)}, ${String(total)}) below 100, got ${String(percent)}`,
  );

  const nearTotal: ReadonlyArray<readonly [received: number, total: number]> = [
    [received, total],
    [999_999_999_999, 1_000_000_000_000],
    [99_999_999_999_999, 100_000_000_000_000],
    [512 * MIB - 1, 512 * MIB],
    [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER],
  ];

  for (const locale of LOCALES) {
    const complete = intlPercent(1, locale);
    const flooredNearTotal = intlPercent(0.999, locale);
    for (const [r, t] of nearTotal) {
      const p = computeProgressPercent(r, t);
      if (p === null || p >= 100) {
        // Floating point already rounds this pair to complete; nothing to assert.
        continue;
      }
      const text = formatPercent(p, locale);
      assert.notStrictEqual(
        text,
        complete,
        `[${locale}] ${String(r)} / ${String(t)} is ${String(p)}% but displays "${text}"`,
      );
      // Rounded down to one decimal, a near-total transfer reads 99.9%.
      assert.strictEqual(
        text,
        flooredNearTotal,
        `[${locale}] ${String(r)} / ${String(t)} (${String(p)}%) should display "${flooredNearTotal}"`,
      );
    }
  }
});

test('exactly complete transfer displays 100', () => {
  for (const locale of LOCALES) {
    const complete = intlPercent(1, locale);
    assert.strictEqual(displayFor(1, 1, locale), complete, `[${locale}] 1 / 1`);
    assert.strictEqual(displayFor(512 * MIB, 512 * MIB, locale), complete, `[${locale}] 512 MiB`);
    assert.strictEqual(
      displayFor(10_000_000_000_000, 10_000_000_000_000, locale),
      complete,
      `[${locale}] 10 TB`,
    );
    // Over-delivery is capped by the model and still reads 100%.
    assert.strictEqual(displayFor(201, 200, locale), complete, `[${locale}] 201 / 200`);
  }
  assert.strictEqual(formatPercent(100, 'en'), '100%');
});

// ---------------------------------------------------------------------------
// Existing behaviour preserved by the extraction
// ---------------------------------------------------------------------------

test('formats percent rounded down to one decimal', () => {
  assert.strictEqual(formatPercent(0, 'en'), '0%');
  assert.strictEqual(formatPercent(12.5, 'en'), '12.5%');
  assert.strictEqual(formatPercent(25, 'en'), '25%');
  // Rounded down, never up.
  assert.strictEqual(formatPercent(33.333, 'en'), '33.3%');
  assert.strictEqual(formatPercent(66.66, 'en'), '66.6%');
  assert.strictEqual(formatPercent(99.95, 'en'), '99.9%');
  assert.strictEqual(formatPercent(99.99, 'en'), '99.9%');
  // Exact one-decimal values survive binary floating point.
  assert.strictEqual(formatPercent(0.3, 'en'), '0.3%');
  assert.strictEqual(formatPercent(99.9, 'en'), '99.9%');
  // Localized via Intl.
  for (const locale of LOCALES) {
    assert.strictEqual(formatPercent(12.5, locale), intlPercent(0.125, locale), `[${locale}] 12.5`);
  }
});

// ---------------------------------------------------------------------------
// Single formatter for visible and accessible text
//
// The window cannot be rendered here (no DOM, no React test packages, and Node
// cannot strip .tsx). Instead, check that the component has no percent
// formatter of its own and uses the model's, so the visible percentage and the
// `aria-valuetext` built from the same `percentText` cannot drift apart.
// ---------------------------------------------------------------------------

test('progress window uses the shared percent formatter', async () => {
  const source = await readFile(WINDOW_SOURCE_URL, 'utf8');
  assert.match(
    source,
    /import\s*\{[^}]*\bformatPercent\b[^}]*\}\s*from\s*'\.\/progress-model'/,
    'ProgressWindow.tsx should import formatPercent from ./progress-model',
  );
  assert.doesNotMatch(
    source,
    /\bfunction\s+formatPercent\b|\bconst\s+formatPercent\b/,
    'ProgressWindow.tsx should not define its own formatPercent',
  );
  assert.doesNotMatch(
    source,
    /style:\s*'percent'/,
    'ProgressWindow.tsx should not format percentages with Intl directly',
  );
});

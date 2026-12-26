import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decodeOptIn } from './settings.ts';

describe('decodeOptIn', () => {
  it('returns true only for literal boolean true', () => {
    assert.strictEqual(decodeOptIn(true), true);
  });

  it('returns false for literal boolean false', () => {
    assert.strictEqual(decodeOptIn(false), false);
  });

  it('returns false for undefined and null', () => {
    assert.strictEqual(decodeOptIn(undefined), false);
    assert.strictEqual(decodeOptIn(null), false);
  });

  it('returns false for strings including truthy or boolean-like values', () => {
    for (const value of ['true', 'TRUE', 'True', '1', 'yes', 'on', 'false', '']) {
      assert.strictEqual(decodeOptIn(value), false);
    }
  });

  it('returns false for numbers including 1 and 0', () => {
    for (const value of [1, 0, -1, 42, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.strictEqual(decodeOptIn(value), false);
    }
  });

  it('returns false for other primitive and callable wrong types', () => {
    assert.strictEqual(decodeOptIn(1n), false);
    assert.strictEqual(decodeOptIn(0n), false);
    assert.strictEqual(decodeOptIn(Symbol('true')), false);
    assert.strictEqual(decodeOptIn(() => true), false);
  });

  it('returns false for objects, arrays, and boxed Booleans', () => {
    for (const value of [
      {},
      { optIn: true },
      { valueOf: () => true },
      [],
      [true],
      new Boolean(true),
    ]) {
      assert.strictEqual(decodeOptIn(value), false);
    }
  });
});

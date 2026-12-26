import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildNativeHostManifest } from './native-host-manifest.mjs';

// Fake synthetic fixtures only (no real install paths, extension IDs, or external data).
// Chromium ID format: strict 32 lowercase characters in [a-p].
const CHROMIUM_FIXTURE_ID = 'abcdefghijklmnopabcdefghijklmnop';

// Firefox ID format: explicit synthetic email-style add-on ID only.
// Documented fixture constraint: no other Firefox ID formats (such as braced GUIDs
// like "{12345678-1234-1234-1234-123456789abc}") are accepted for this fixture.
const FIREFOX_FIXTURE_ID = 'velocitydm-fixture@example.invalid';

const CANONICAL_WIN_DIR = 'C:\\FakeInstall\\VelocityDM';
const ALT_CANONICAL_WIN_DIR = 'D:\\Fixtures\\VelocityDM\\Host';

describe('buildNativeHostManifest (SPEC 3.3 / 5.3 PACK-03)', () => {
  test('builds Chromium native host manifest fixture', () => {
    const manifest = buildNativeHostManifest({
      browser: 'chromium',
      directory: CANONICAL_WIN_DIR,
      extensionId: CHROMIUM_FIXTURE_ID,
    });

    assert.equal(typeof manifest, 'object');
    assert.notEqual(manifest, null);
    assert.equal(manifest.name, 'org.velocitydm.nmh');
    assert.equal(manifest.type, 'stdio');
    assert.equal(manifest.path, 'C:\\FakeInstall\\VelocityDM\\velocity-nmh.exe');
    assert.equal(typeof manifest.description, 'string');
    assert.ok(manifest.description.trim().length > 0);
    assert.deepEqual(manifest.allowed_origins, [
      `chrome-extension://${CHROMIUM_FIXTURE_ID}/`,
    ]);
    assert.equal('allowed_extensions' in manifest, false);
    assert.deepEqual(Object.keys(manifest).sort(), [
      'allowed_origins',
      'description',
      'name',
      'path',
      'type',
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(manifest)), manifest);
  });

  test('builds Firefox native host manifest fixture with explicit email-style ID', () => {
    const manifest = buildNativeHostManifest({
      browser: 'firefox',
      directory: ALT_CANONICAL_WIN_DIR,
      extensionId: FIREFOX_FIXTURE_ID,
    });

    assert.equal(typeof manifest, 'object');
    assert.notEqual(manifest, null);
    assert.equal(manifest.name, 'org.velocitydm.nmh');
    assert.equal(manifest.type, 'stdio');
    assert.equal(manifest.path, 'D:\\Fixtures\\VelocityDM\\Host\\velocity-nmh.exe');
    assert.equal(typeof manifest.description, 'string');
    assert.ok(manifest.description.trim().length > 0);
    assert.deepEqual(manifest.allowed_extensions, [FIREFOX_FIXTURE_ID]);
    assert.equal('allowed_origins' in manifest, false);
    assert.deepEqual(Object.keys(manifest).sort(), [
      'allowed_extensions',
      'description',
      'name',
      'path',
      'type',
    ]);
    assert.deepEqual(JSON.parse(JSON.stringify(manifest)), manifest);
  });

  test('is pure: does not mutate input and returns distinct JSON-serializable objects', () => {
    const input = Object.freeze({
      browser: 'chromium',
      directory: CANONICAL_WIN_DIR,
      extensionId: CHROMIUM_FIXTURE_ID,
    });

    const first = buildNativeHostManifest(input);
    const second = buildNativeHostManifest(input);

    assert.equal(typeof first, 'object');
    assert.notEqual(first, null);
    assert.deepEqual(first, second);
    assert.notEqual(first, second);
    assert.notEqual(first.allowed_origins, second.allowed_origins);
  });

  describe('options and browser validation', () => {
    test('rejects missing or non-object options without default IDs or paths', () => {
      assert.throws(() => buildNativeHostManifest(), Error);
      assert.throws(() => buildNativeHostManifest(undefined), Error);
      assert.throws(() => buildNativeHostManifest(null), Error);
      assert.throws(() => buildNativeHostManifest({}), Error);
    });

    test('rejects missing, unsupported, or control-char browser values', () => {
      for (const browser of [undefined, null, '', '   ', 'safari', 'chromium\n', 'firefox\0', 123]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser,
              directory: CANONICAL_WIN_DIR,
              extensionId: CHROMIUM_FIXTURE_ID,
            }),
          Error,
        );
      }
    });
  });

  describe('directory path validation (strict canonical local Windows drive paths)', () => {
    test('rejects missing, blank, or non-string directories', () => {
      for (const directory of [undefined, null, '', '   ', 42]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'chromium',
              directory,
              extensionId: CHROMIUM_FIXTURE_ID,
            }),
          Error,
        );
      }
    });

    test('rejects UNC and Windows device/extended paths', () => {
      for (const directory of [
        '\\\\fake-server\\share\\VelocityDM',
        '\\\\?\\C:\\FakeInstall\\VelocityDM',
        '\\\\.\\C:\\FakeInstall\\VelocityDM',
      ]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'chromium',
              directory,
              extensionId: CHROMIUM_FIXTURE_ID,
            }),
          Error,
        );
      }
    });

    test('rejects relative, drive-relative, and root-relative paths', () => {
      for (const directory of [
        'VelocityDM',
        '.\\VelocityDM',
        '..\\VelocityDM',
        'C:FakeInstall\\VelocityDM',
        '\\FakeInstall\\VelocityDM',
      ]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'chromium',
              directory,
              extensionId: CHROMIUM_FIXTURE_ID,
            }),
          Error,
        );
      }
    });

    test('rejects path traversal and dot segments', () => {
      for (const directory of [
        'C:\\FakeInstall\\..\\VelocityDM',
        'C:\\FakeInstall\\VelocityDM\\..',
        'C:\\FakeInstall\\.\\VelocityDM',
      ]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'chromium',
              directory,
              extensionId: CHROMIUM_FIXTURE_ID,
            }),
          Error,
        );
      }
    });

    test('rejects non-canonical slashes, duplicate separators, trailing slash, and padding whitespace', () => {
      for (const directory of [
        'C:/FakeInstall/VelocityDM',
        'C:\\FakeInstall\\\\VelocityDM',
        'C:\\FakeInstall\\VelocityDM\\',
        ' C:\\FakeInstall\\VelocityDM',
        'C:\\FakeInstall\\VelocityDM ',
      ]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'chromium',
              directory,
              extensionId: CHROMIUM_FIXTURE_ID,
            }),
          Error,
        );
      }
    });

    test('rejects ASCII control characters in directory', () => {
      for (const directory of [
        'C:\\FakeInstall\\VelocityDM\0',
        'C:\\FakeInstall\\Velocity\nDM',
        'C:\\FakeInstall\\Velocity\rDM',
        'C:\\FakeInstall\\Velocity\tDM',
        'C:\\FakeInstall\\Velocity\x1fDM',
      ]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'chromium',
              directory,
              extensionId: CHROMIUM_FIXTURE_ID,
            }),
          Error,
        );
      }
    });
  });

  describe('Chromium extension ID validation (32 lowercase a-p chars)', () => {
    test('rejects missing, blank, or non-string Chromium extension IDs', () => {
      for (const extensionId of [undefined, null, '', '   ', 123]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'chromium',
              directory: CANONICAL_WIN_DIR,
              extensionId,
            }),
          Error,
        );
      }
    });

    test('rejects wildcards and pre-wrapped chrome-extension origins', () => {
      for (const extensionId of [
        '*',
        'chrome-extension://*/',
        `chrome-extension://${CHROMIUM_FIXTURE_ID}/`,
        'abcdefghijklmnopabcdefghijklmno*',
      ]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'chromium',
              directory: CANONICAL_WIN_DIR,
              extensionId,
            }),
          Error,
        );
      }
    });

    test('rejects wrong length, uppercase, non-a-p characters, control chars, and Firefox IDs', () => {
      for (const extensionId of [
        'abcdefghijklmnopabcdefghijklmno', // 31 chars
        'abcdefghijklmnopabcdefghijklmnopa', // 33 chars
        'ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP', // uppercase
        'qbcdefghijklmnopabcdefghijklmnop', // outside a-p
        '1bcdefghijklmnopabcdefghijklmnop', // digit
        'abcdefghijklmnop-bcdefghijklmnop', // hyphen
        'abcdefghijklmnopabcdefghijklmno\n', // control char
        `${CHROMIUM_FIXTURE_ID}\0`, // NUL control char
        FIREFOX_FIXTURE_ID, // Firefox format rejected for Chromium
      ]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'chromium',
              directory: CANONICAL_WIN_DIR,
              extensionId,
            }),
          Error,
        );
      }
    });
  });

  describe('Firefox extension ID validation (explicit synthetic email-style only)', () => {
    test('rejects missing, blank, or non-string Firefox extension IDs', () => {
      for (const extensionId of [undefined, null, '', '   ', 123]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'firefox',
              directory: ALT_CANONICAL_WIN_DIR,
              extensionId,
            }),
          Error,
        );
      }
    });

    test('rejects non-email Firefox ID formats (no other formats accepted for this fixture)', () => {
      for (const extensionId of [
        '{12345678-1234-1234-1234-123456789abc}', // braced GUID format explicitly unsupported for this fixture
        CHROMIUM_FIXTURE_ID, // Chromium format rejected for Firefox
        'velocitydm-fixture', // missing @domain
        'velocitydm-fixture@localhost', // missing dot-separated domain
        '@example.invalid', // empty local part
        'velocitydm-fixture@', // empty domain
        'velocity dm@example.invalid', // whitespace in local part
      ]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'firefox',
              directory: ALT_CANONICAL_WIN_DIR,
              extensionId,
            }),
          Error,
        );
      }
    });

    test('rejects wildcards and control characters in Firefox extension IDs', () => {
      for (const extensionId of [
        '*',
        '*@example.invalid',
        'velocitydm-fixture@*',
        `${FIREFOX_FIXTURE_ID}\n`,
        `${FIREFOX_FIXTURE_ID}\0`,
        'velocitydm\tfixture@example.invalid',
      ]) {
        assert.throws(
          () =>
            buildNativeHostManifest({
              browser: 'firefox',
              directory: ALT_CANONICAL_WIN_DIR,
              extensionId,
            }),
          Error,
        );
      }
    });
  });
});

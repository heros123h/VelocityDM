import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildNativeHostManifest } from './native-host-manifest.mjs';

// Fake synthetic fixtures only (no real install paths, extension IDs, or external data).
const CHROMIUM_FIXTURE_ID = 'abcdefghijklmnopabcdefghijklmnop';
const CANONICAL_WIN_DIR = 'C:\\FakeInstall\\VelocityDM';

describe('buildNativeHostManifest Windows reserved device path checks', () => {
  test('accepts valid canonical Windows directory path', () => {
    const manifest = buildNativeHostManifest({
      browser: 'chromium',
      directory: CANONICAL_WIN_DIR,
      extensionId: CHROMIUM_FIXTURE_ID,
    });

    assert.equal(manifest.name, 'org.velocitydm.nmh');
    assert.equal(manifest.type, 'stdio');
    assert.equal(manifest.path, 'C:\\FakeInstall\\VelocityDM\\velocity-nmh.exe');
    assert.deepEqual(manifest.allowed_origins, [
      `chrome-extension://${CHROMIUM_FIXTURE_ID}/`,
    ]);
  });

  // Microsoft Win32 file naming docs reserve COM/LPT with superscript digits
  // U+00B9, U+00B2, and U+00B3 as Windows device names (with or without extensions).
  test('rejects superscript Windows device names', () => {
    const superscriptDeviceDirs = [
      'C:\\FakeInstall\\COM\u00b9',
      'C:\\FakeInstall\\COM\u00b2',
      'C:\\FakeInstall\\COM\u00b3',
      'C:\\FakeInstall\\LPT\u00b9',
      'C:\\FakeInstall\\LPT\u00b2',
      'C:\\FakeInstall\\LPT\u00b3',
      'C:\\FakeInstall\\COM\u00b9.txt',
      'C:\\FakeInstall\\COM\u00b2.txt',
      'C:\\FakeInstall\\COM\u00b3.txt',
      'C:\\FakeInstall\\LPT\u00b9.txt',
      'C:\\FakeInstall\\LPT\u00b2.txt',
      'C:\\FakeInstall\\LPT\u00b3.txt',
      'C:\\FakeInstall\\com\u00b9\\VelocityDM',
      'C:\\FakeInstall\\Com\u00b2.log\\VelocityDM',
      'C:\\FakeInstall\\com\u00b3.tar.gz',
      'C:\\FakeInstall\\lpt\u00b9\\VelocityDM',
      'C:\\FakeInstall\\Lpt\u00b2.cfg\\VelocityDM',
      'C:\\FakeInstall\\lpt\u00b3.bak.tmp',
    ];

    for (const directory of superscriptDeviceDirs) {
      assert.throws(
        () =>
          buildNativeHostManifest({
            browser: 'chromium',
            directory,
            extensionId: CHROMIUM_FIXTURE_ID,
          }),
        Error,
        `Expected rejection for superscript device path: ${directory}`,
      );
    }
  });

  test('rejects noncanonical padded Windows device stems', () => {
    const paddedDeviceStemDirs = [
      'C:\\FakeInstall\\CON .txt',
      'C:\\FakeInstall\\CON   .log',
      'C:\\FakeInstall\\con .ext\\VelocityDM',
      'C:\\FakeInstall\\PRN .txt',
      'C:\\FakeInstall\\AUX .txt',
      'C:\\FakeInstall\\NUL .txt',
      'C:\\FakeInstall\\COM1 .txt',
      'C:\\FakeInstall\\LPT1 .txt',
      'C:\\FakeInstall\\COM\u00b9 .txt',
      'C:\\FakeInstall\\LPT\u00b2 .txt',
      'C:\\FakeInstall\\lpt\u00b3  .ext\\VelocityDM',
    ];

    for (const directory of paddedDeviceStemDirs) {
      assert.throws(
        () =>
          buildNativeHostManifest({
            browser: 'chromium',
            directory,
            extensionId: CHROMIUM_FIXTURE_ID,
          }),
        Error,
        `Expected rejection for padded device stem path: ${directory}`,
      );
    }
  });
});

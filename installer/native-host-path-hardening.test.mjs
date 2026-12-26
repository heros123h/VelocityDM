import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildNativeHostManifest } from './native-host-manifest.mjs';

// Pure synthetic fixtures only (no real files, install paths, registry, browser, or extension IDs).
const CHROMIUM_FIXTURE_ID = 'abcdefghijklmnopabcdefghijklmnop';
const FIREFOX_FIXTURE_ID = 'velocitydm-fixture@example.invalid';

const RESERVED_DOS_SEGMENTS = [
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
];

function assertDirectoryRejected(directory) {
  assert.throws(
    () =>
      buildNativeHostManifest({
        browser: 'chromium',
        directory,
        extensionId: CHROMIUM_FIXTURE_ID,
      }),
    Error,
    `Expected Chromium manifest builder to reject directory: ${JSON.stringify(directory)}`,
  );

  assert.throws(
    () =>
      buildNativeHostManifest({
        browser: 'firefox',
        directory,
        extensionId: FIREFOX_FIXTURE_ID,
      }),
    Error,
    `Expected Firefox manifest builder to reject directory: ${JSON.stringify(directory)}`,
  );
}

describe('buildNativeHostManifest Windows path hardening', () => {
  test('rejects reserved DOS path segments', () => {
    for (const segment of RESERVED_DOS_SEGMENTS) {
      assertDirectoryRejected(`C:\\${segment}\\VelocityDM`);
      assertDirectoryRejected(`C:\\FakeInstall\\${segment}\\VelocityDM`);
      assertDirectoryRejected(`C:\\FakeInstall\\${segment}`);
    }
  });

  test('rejects interior path segments with trailing dot or space', () => {
    for (const directory of [
      'C:\\FakeInstall\\Vendor.\\VelocityDM',
      'C:\\FakeInstall\\Vendor..\\VelocityDM',
      'C:\\FakeInstall\\Vendor \\VelocityDM',
      'C:\\FakeInstall\\Vendor  \\VelocityDM',
      'C:\\FakeInstall\\Vendor. \\VelocityDM',
      'C:\\FakeInstall\\Vendor .\\VelocityDM',
      'D:\\Fixture.\\Nested\\VelocityDM',
      'D:\\Fixture \\Nested\\VelocityDM',
    ]) {
      assertDirectoryRejected(directory);
    }
  });

  test('rejects mixed-case reserved DOS path segments', () => {
    for (const directory of [
      'C:\\FakeInstall\\con\\VelocityDM',
      'C:\\FakeInstall\\CoN',
      'C:\\FakeInstall\\pRn\\VelocityDM',
      'C:\\FakeInstall\\AuX',
      'C:\\FakeInstall\\nUl\\VelocityDM',
      'C:\\FakeInstall\\Com1\\VelocityDM',
      'C:\\FakeInstall\\cOm9',
      'C:\\FakeInstall\\lPt1\\VelocityDM',
      'C:\\FakeInstall\\LpT9',
    ]) {
      assertDirectoryRejected(directory);
    }
  });

  test('rejects reserved DOS device names with extensions', () => {
    for (const directory of [
      'C:\\FakeInstall\\CON.txt\\VelocityDM',
      'C:\\FakeInstall\\PRN.dir\\VelocityDM',
      'C:\\FakeInstall\\AUX.bak',
      'C:\\FakeInstall\\NUL.exe',
      'C:\\FakeInstall\\COM1.log\\VelocityDM',
      'C:\\FakeInstall\\COM9.dat',
      'C:\\FakeInstall\\LPT1.cfg\\VelocityDM',
      'C:\\FakeInstall\\LPT9.tar.gz',
      'C:\\FakeInstall\\nul.txt\\VelocityDM',
      'C:\\FakeInstall\\CoM2.json',
    ]) {
      assertDirectoryRejected(directory);
    }
  });

  test('accepts a normal Windows path with a legitimate interior space within a component', () => {
    const chromiumDir = 'C:\\Fake Install\\Velocity DM';
    const chromiumManifest = buildNativeHostManifest({
      browser: 'chromium',
      directory: chromiumDir,
      extensionId: CHROMIUM_FIXTURE_ID,
    });

    assert.equal(chromiumManifest.name, 'org.velocitydm.nmh');
    assert.equal(chromiumManifest.type, 'stdio');
    assert.equal(chromiumManifest.path, 'C:\\Fake Install\\Velocity DM\\velocity-nmh.exe');
    assert.deepEqual(chromiumManifest.allowed_origins, [
      `chrome-extension://${CHROMIUM_FIXTURE_ID}/`,
    ]);
    assert.equal('allowed_extensions' in chromiumManifest, false);
    assert.deepEqual(JSON.parse(JSON.stringify(chromiumManifest)), chromiumManifest);

    const firefoxDir = 'D:\\Fixture Root\\Velocity DM\\Host';
    const firefoxManifest = buildNativeHostManifest({
      browser: 'firefox',
      directory: firefoxDir,
      extensionId: FIREFOX_FIXTURE_ID,
    });

    assert.equal(firefoxManifest.name, 'org.velocitydm.nmh');
    assert.equal(firefoxManifest.type, 'stdio');
    assert.equal(firefoxManifest.path, 'D:\\Fixture Root\\Velocity DM\\Host\\velocity-nmh.exe');
    assert.deepEqual(firefoxManifest.allowed_extensions, [FIREFOX_FIXTURE_ID]);
    assert.equal('allowed_origins' in firefoxManifest, false);
    assert.deepEqual(JSON.parse(JSON.stringify(firefoxManifest)), firefoxManifest);
  });
});

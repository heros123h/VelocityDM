import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyPassiveManifest } from './verify-passive-extension.mjs';

const FORBIDDEN_KEYS = [
  'host_permissions',
  'optional_host_permissions',
  'optional_permissions',
  'background',
  'content_scripts',
  'externally_connectable',
  'devtools_page',
  'side_panel',
];

function createValidManifest(overrides = {}) {
  return {
    manifest_version: 3,
    name: 'VelocityDM Passive Preview',
    version: '0.1.0',
    permissions: ['storage'],
    action: {
      default_popup: 'popup.html',
    },
    ...overrides,
  };
}

test('accepts passive manifest', () => {
  assert.equal(verifyPassiveManifest(createValidManifest()), true);
});

test('rejects non-object manifest values', () => {
  const invalidValues = [
    null,
    undefined,
    true,
    false,
    0,
    3,
    '',
    '{"manifest_version":3,"permissions":["storage"],"action":{"default_popup":"popup.html"}}',
    [],
    [createValidManifest()],
  ];

  for (const value of invalidValues) {
    assert.equal(verifyPassiveManifest(value), false);
  }
});

test('rejects manifests that are not MV3', () => {
  const missingVersion = createValidManifest();
  delete missingVersion.manifest_version;

  assert.equal(verifyPassiveManifest(missingVersion), false);
  assert.equal(verifyPassiveManifest(createValidManifest({ manifest_version: 2 })), false);
  assert.equal(verifyPassiveManifest(createValidManifest({ manifest_version: 4 })), false);
  assert.equal(verifyPassiveManifest(createValidManifest({ manifest_version: '3' })), false);
  assert.equal(verifyPassiveManifest(createValidManifest({ manifest_version: null })), false);
});

test('rejects manifests unless permissions is exactly ["storage"]', () => {
  const missingPermissions = createValidManifest();
  delete missingPermissions.permissions;

  const invalidPermissions = [
    undefined,
    null,
    'storage',
    { storage: true },
    [],
    ['tabs'],
    ['activeTab'],
    ['storage', 'tabs'],
    ['tabs', 'storage'],
    ['storage', 'storage'],
    ['STORAGE'],
    [' storage '],
    [1],
  ];

  assert.equal(verifyPassiveManifest(missingPermissions), false);

  for (const permissions of invalidPermissions) {
    assert.equal(verifyPassiveManifest(createValidManifest({ permissions })), false);
  }
});

test('rejects manifests unless action.default_popup is exactly "popup.html"', () => {
  const missingAction = createValidManifest();
  delete missingAction.action;

  const invalidActions = [
    undefined,
    null,
    true,
    'popup.html',
    [],
    {},
    { default_popup: undefined },
    { default_popup: null },
    { default_popup: '' },
    { default_popup: './popup.html' },
    { default_popup: '/popup.html' },
    { default_popup: 'popup.html ' },
    { default_popup: 'index.html' },
    { default_popup: 'POPUP.HTML' },
    { default_popup: ['popup.html'] },
    { default_popup: 123 },
  ];

  assert.equal(verifyPassiveManifest(missingAction), false);

  for (const action of invalidActions) {
    assert.equal(verifyPassiveManifest(createValidManifest({ action })), false);
  }
});

test('rejects forbidden manifest keys when populated', () => {
  const populatedValues = {
    host_permissions: ['https://example.com/*'],
    optional_host_permissions: ['https://example.com/*'],
    optional_permissions: ['tabs'],
    background: { service_worker: 'background.js' },
    content_scripts: [{ matches: ['https://example.com/*'], js: ['content.js'] }],
    externally_connectable: { matches: ['https://example.com/*'] },
    devtools_page: 'devtools.html',
    side_panel: { default_path: 'sidepanel.html' },
  };

  for (const key of FORBIDDEN_KEYS) {
    assert.equal(
      verifyPassiveManifest(createValidManifest({ [key]: populatedValues[key] })),
      false,
      `expected ${key} to be rejected`,
    );
  }
});

test('rejects forbidden manifest keys even when empty or nullish', () => {
  const emptyValues = [[], {}, '', null, undefined, false];

  for (const key of FORBIDDEN_KEYS) {
    for (const emptyValue of emptyValues) {
      assert.equal(
        verifyPassiveManifest(createValidManifest({ [key]: emptyValue })),
        false,
        `expected empty ${key} (${String(emptyValue)}) to be rejected`,
      );
    }
  }
});

test('does not log any manifest contents', () => {
  const methods = ['log', 'info', 'warn', 'error', 'debug'];
  const originals = new Map();
  const calls = [];

  for (const method of methods) {
    originals.set(method, console[method]);
    console[method] = (...args) => {
      calls.push([method, ...args]);
    };
  }

  try {
    verifyPassiveManifest(createValidManifest({ name: 'SECRET_MANIFEST_SENTINEL' }));
    verifyPassiveManifest(
      createValidManifest({
        name: 'SECRET_MANIFEST_SENTINEL',
        host_permissions: ['https://secret.invalid/*'],
      }),
    );
    verifyPassiveManifest('SECRET_MANIFEST_SENTINEL');
  } finally {
    for (const [method, original] of originals) {
      console[method] = original;
    }
  }

  assert.equal(calls.length, 0);
});

test('preview verifier rejects a missing popup file', () => {
  const verifierPath = fileURLToPath(
    new URL('./verify-passive-extension.mjs', import.meta.url),
  );
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'velocitydm-pack04-'));

  try {
    const manifestPath = path.resolve(tempDir, 'manifest.json');
    writeFileSync(
      manifestPath,
      `${JSON.stringify(createValidManifest(), null, 2)}\n`,
      'utf8',
    );

    const result = spawnSync(process.execPath, [verifierPath, manifestPath], {
      encoding: 'utf8',
      timeout: 5000,
      shell: false,
    });

    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1, 'PACK04_MISSING_POPUP_RED');
    assert.match(result.stderr, /missing popup\.html/);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('preview verifier rejects a missing local module chunk', () => {
  const verifierPath = fileURLToPath(
    new URL('./verify-passive-extension.mjs', import.meta.url),
  );
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'velocitydm-pack02-'));

  try {
    const manifestPath = path.resolve(tempDir, 'manifest.json');
    const popupPath = path.resolve(tempDir, 'popup.html');
    writeFileSync(
      manifestPath,
      `${JSON.stringify(createValidManifest(), null, 2)}\n`,
      'utf8',
    );
    writeFileSync(
      popupPath,
      [
        '<!doctype html>',
        '<html lang="en">',
        '  <head>',
        '    <meta charset="UTF-8" />',
        '    <title>VelocityDM Passive Preview</title>',
        '    <script type="module" crossorigin src="/chunks/missing.js"></script>',
        '  </head>',
        '  <body>',
        '    <div id="root"></div>',
        '  </body>',
        '</html>',
        '',
      ].join('\n'),
      'utf8',
    );

    const result = spawnSync(process.execPath, [verifierPath, manifestPath], {
      encoding: 'utf8',
      timeout: 5000,
      shell: false,
    });

    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1, 'PACK02_MISSING_MODULE_RED');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('preview verifier accepts a present WXT module chunk', () => {
  const verifierPath = fileURLToPath(
    new URL('./verify-passive-extension.mjs', import.meta.url),
  );
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'velocitydm-pack02-'));

  try {
    const manifestPath = path.resolve(tempDir, 'manifest.json');
    const popupPath = path.resolve(tempDir, 'popup.html');
    const chunksDir = path.resolve(tempDir, 'chunks');
    const chunkPath = path.resolve(chunksDir, 'popup.js');
    mkdirSync(chunksDir, { recursive: true });
    writeFileSync(
      manifestPath,
      `${JSON.stringify(createValidManifest(), null, 2)}\n`,
      'utf8',
    );
    writeFileSync(
      popupPath,
      [
        '<!doctype html>',
        '<html lang="en">',
        '  <head>',
        '    <meta charset="UTF-8" />',
        '    <title>VelocityDM Passive Preview</title>',
        '    <script type="module" crossorigin src="/chunks/popup.js"></script>',
        '  </head>',
        '  <body>',
        '    <div id="root"></div>',
        '  </body>',
        '</html>',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(chunkPath, 'export const ready = true;\n', 'utf8');

    const result = spawnSync(process.execPath, [verifierPath, manifestPath], {
      encoding: 'utf8',
      timeout: 5000,
      shell: false,
    });

    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^OK/);
    assert.equal(result.stderr, '');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

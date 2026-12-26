/**
 * VelocityDM v1.0 Milestone D — Deterministic Installer Contract Regression Suite.
 *
 * Runs with zero external dependencies via `node --test tests/e2e/installer-contract.test.mjs`.
 * Verifies:
 *  1. Existing WXT extension build artifacts & source alignment (org.velocitydm.nmh + Gecko ID).
 *  2. Explicit stable Chromium ([a-p]{32}) and Firefox Gecko ID fail-closed validation.
 *  3. Exact org.velocitydm.nmh JSON manifest rendering & RFC 8259 Windows path escaping.
 *  4. Per-user HKCU registry install/upgrade/conflict/uninstall ownership verification,
 *     foreign-entry protection, and preservation of unrelated sibling registrations.
 *  5. Static contracts for src-tauri/tauri.windows.conf.json and NSIS source files
 *     (windows-hooks.nsh, windows-hooks.nsi, per-user-plan.nsi).
 *  6. PE metadata & packer auditor unit tests using in-memory synthetic PE byte buffers
 *     (NEVER written to disk or launched as fake product artifacts).
 *  7. Explicit BLOCKED state of tests/e2e/run-product-gate.mjs when real Core v1.0
 *     product binaries are not yet present.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyOwnedInstall,
  applyOwnedUninstall,
  BROWSER_REGISTRY_TARGETS,
  buildChromiumManifest,
  buildFirefoxManifest,
  createInMemoryWindowsEnv,
  escapeJsonStringValue,
  inspectWxtExtensionArtifacts,
  InstallerContractError,
  NATIVE_HOST_NAME,
  OWNERSHIP_REG_KEY,
  planPerUserInstall,
  validateAbsoluteNmhExePath,
  validateChromiumExtensionIds,
  validateFirefoxExtensionIds,
} from '../../installer/nmh-manifest.mjs';
import {
  auditPeBuffer,
  IMAGE_SCN_MEM_EXECUTE,
  IMAGE_SCN_MEM_WRITE,
} from '../../installer/pe-metadata-audit.mjs';
import {
  evaluateProductRuntimeGate,
  EXIT_BLOCKED,
} from './run-product-gate.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const VALID_CHROMIUM_ID_A = 'abcdefghijklmnopabcdefghijklmnop';
const VALID_CHROMIUM_ID_B = 'ponmlkjihgfedcbaponmlkjihgfedcba';
const VALID_FIREFOX_ID = 'velocitydm@velocitydm.org';

function readRepoFile(...segments) {
  return fs.readFileSync(path.join(REPO_ROOT, ...segments), 'utf8');
}

// ---------------------------------------------------------------------------
// Synthetic in-memory PE32+ builder for PE auditor unit testing ONLY.
// Never written to disk, never executed, never used to claim product pass.
// ---------------------------------------------------------------------------
function align4(n) {
  return (n + 3) & ~3;
}

function buildVersionNode(key, valueBuf, wType, childrenBufs = []) {
  const keyBuf = Buffer.from(`${key}\0`, 'utf16le');
  const headerLen = 6 + keyBuf.length;
  const valOffset = align4(headerLen);
  const valLenBytes = valueBuf.length;
  const wValueLength = wType === 1 ? Math.floor(valLenBytes / 2) : valLenBytes;
  let cur = align4(valOffset + valLenBytes);

  const childOffsets = [];
  for (const child of childrenBufs) {
    childOffsets.push(cur);
    cur = align4(cur + child.length);
  }
  const totalLen = cur;
  const out = Buffer.alloc(totalLen);
  out.writeUInt16LE(totalLen, 0);
  out.writeUInt16LE(wValueLength, 2);
  out.writeUInt16LE(wType, 4);
  keyBuf.copy(out, 6);
  valueBuf.copy(out, valOffset);
  for (let i = 0; i < childrenBufs.length; i += 1) {
    childrenBufs[i].copy(out, childOffsets[i]);
  }
  return out;
}

function buildSyntheticVersionInfoBlob({
  fileVersionParts = [1, 0, 0, 0],
  productVersionParts = [1, 0, 0, 0],
  strings = {
    ProductName: 'VelocityDM',
    FileDescription: 'VelocityDM Open-Source Download Manager',
    LegalCopyright: 'Copyright (c) 2026 VelocityDM Contributors (MIT License)',
    FileVersion: '1.0.0.0',
    ProductVersion: '1.0.0.0',
    OriginalFilename: 'VelocityDM.exe',
  },
} = {}) {
  const fixed = Buffer.alloc(52);
  fixed.writeUInt32LE(0xfeef04bd, 0);
  fixed.writeUInt32LE((((fileVersionParts[0] & 0xffff) << 16) | (fileVersionParts[1] & 0xffff)) >>> 0, 8);
  fixed.writeUInt32LE((((fileVersionParts[2] & 0xffff) << 16) | (fileVersionParts[3] & 0xffff)) >>> 0, 12);
  fixed.writeUInt32LE((((productVersionParts[0] & 0xffff) << 16) | (productVersionParts[1] & 0xffff)) >>> 0, 16);
  fixed.writeUInt32LE((((productVersionParts[2] & 0xffff) << 16) | (productVersionParts[3] & 0xffff)) >>> 0, 20);

  const strNodes = Object.entries(strings).map(([k, v]) =>
    buildVersionNode(k, Buffer.from(`${v}\0`, 'utf16le'), 1),
  );
  const stringTable = buildVersionNode('040904b0', Buffer.alloc(0), 1, strNodes);
  const stringFileInfo = buildVersionNode('StringFileInfo', Buffer.alloc(0), 1, [stringTable]);
  return buildVersionNode('VS_VERSION_INFO', fixed, 0, [stringFileInfo]);
}

function buildSyntheticRsrcSection(rsrcRva, entries) {
  // Layout:
  // Root dir (16 + N*8)
  // For each entry: Level-2 dir (24 bytes), Level-3 dir (24 bytes), DataEntry (16 bytes)
  // Followed by aligned raw data blobs
  const rootDirSize = 16 + entries.length * 8;
  const perEntryMetaSize = 24 + 24 + 16;
  const metaTotal = rootDirSize + entries.length * perEntryMetaSize;

  let dataCursor = align4(metaTotal);
  const blobOffsets = [];
  for (const e of entries) {
    blobOffsets.push(dataCursor);
    dataCursor = align4(dataCursor + e.data.length);
  }

  const out = Buffer.alloc(Math.max(512, dataCursor));
  out.writeUInt16LE(0, 12); // NumberOfNamedEntries
  out.writeUInt16LE(entries.length, 14); // NumberOfIdEntries

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const metaBase = rootDirSize + i * perEntryMetaSize;
    const lvl2Off = metaBase;
    const lvl3Off = metaBase + 24;
    const dataEntryOff = metaBase + 48;

    // Root entry -> subdir lvl2
    out.writeUInt32LE(e.typeId, 16 + i * 8);
    out.writeUInt32LE((0x80000000 | lvl2Off) >>> 0, 16 + i * 8 + 4);

    // Lvl2 dir (1 id entry -> subdir lvl3)
    out.writeUInt16LE(1, lvl2Off + 14);
    out.writeUInt32LE(1, lvl2Off + 16);
    out.writeUInt32LE((0x80000000 | lvl3Off) >>> 0, lvl2Off + 20);

    // Lvl3 dir (1 id entry -> DataEntry)
    out.writeUInt16LE(1, lvl3Off + 14);
    out.writeUInt32LE(1033, lvl3Off + 16);
    out.writeUInt32LE(dataEntryOff, lvl3Off + 20);

    // DataEntry
    out.writeUInt32LE(rsrcRva + blobOffsets[i], dataEntryOff);
    out.writeUInt32LE(e.data.length, dataEntryOff + 4);

    e.data.copy(out, blobOffsets[i]);
  }

  return out;
}

function buildSyntheticPe32Plus({
  textSectionName = '.text',
  textCharacteristics = 0x60000020, // MEM_READ | MEM_EXECUTE | CNT_CODE
  textBytes = Buffer.alloc(1024, 0x90),
  textVirtualSize = undefined,
  extraSections = [],
  manifestXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><trustInfo xmlns="urn:schemas-microsoft-com:asm.v3"><security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/></requestedPrivileges></security></trustInfo></assembly>',
  versionBlob = buildSyntheticVersionInfoBlob(),
  injectUpxMagic = false,
} = {}) {
  const peOffset = 0x80;
  const optHeaderSize = 240; // PE32+ standard with 16 data directories
  const rsrcEntries = [];
  if (versionBlob !== null) {
    rsrcEntries.push({ typeId: 16, data: versionBlob });
  }
  if (manifestXml !== null) {
    rsrcEntries.push({ typeId: 24, data: Buffer.from(manifestXml, 'utf8') });
  }

  const rsrcRva = 0x4000;
  const rsrcBytes = rsrcEntries.length > 0 ? buildSyntheticRsrcSection(rsrcRva, rsrcEntries) : null;

  const sectionSpecs = [
    {
      name: textSectionName,
      virtualSize: textVirtualSize ?? textBytes.length,
      virtualAddress: 0x1000,
      rawBytes: textBytes,
      characteristics: textCharacteristics,
    },
    ...extraSections,
  ];
  if (rsrcBytes !== null) {
    sectionSpecs.push({
      name: '.rsrc',
      virtualSize: rsrcBytes.length,
      virtualAddress: rsrcRva,
      rawBytes: rsrcBytes,
      characteristics: 0x40000040,
    });
  }

  const headersEnd = peOffset + 4 + 20 + optHeaderSize + sectionSpecs.length * 40;
  const firstRawOffset = Math.ceil(headersEnd / 512) * 512;

  let rawCursor = firstRawOffset;
  const sectionOffsets = [];
  for (const spec of sectionSpecs) {
    if (spec.rawBytes.length === 0) {
      sectionOffsets.push(0);
    } else {
      sectionOffsets.push(rawCursor);
      rawCursor += Math.ceil(spec.rawBytes.length / 512) * 512;
    }
  }

  const buf = Buffer.alloc(rawCursor);
  buf.writeUInt16LE(0x5a4d, 0); // MZ
  buf.writeUInt32LE(peOffset, 0x3c);
  buf.writeUInt32LE(0x00004550, peOffset); // PE\0\0

  const coffOffset = peOffset + 4;
  buf.writeUInt16LE(0x8664, coffOffset); // x64
  buf.writeUInt16LE(sectionSpecs.length, coffOffset + 2);
  buf.writeUInt16LE(optHeaderSize, coffOffset + 16);
  buf.writeUInt16LE(0x0022, coffOffset + 18);

  const optOffset = coffOffset + 20;
  buf.writeUInt16LE(0x020b, optOffset); // PE32+
  buf.writeUInt32LE(16, optOffset + 108); // NumberOfRvaAndSizes

  if (rsrcBytes !== null) {
    const dataDirOffset = optOffset + 112;
    buf.writeUInt32LE(rsrcRva, dataDirOffset + 2 * 8);
    buf.writeUInt32LE(rsrcBytes.length, dataDirOffset + 2 * 8 + 4);
  }

  const secTableOffset = optOffset + optHeaderSize;
  for (let i = 0; i < sectionSpecs.length; i += 1) {
    const spec = sectionSpecs[i];
    const off = secTableOffset + i * 40;
    Buffer.from(spec.name.slice(0, 8), 'ascii').copy(buf, off);
    buf.writeUInt32LE(spec.virtualSize, off + 8);
    buf.writeUInt32LE(spec.virtualAddress, off + 12);
    buf.writeUInt32LE(spec.rawBytes.length, off + 16);
    buf.writeUInt32LE(sectionOffsets[i], off + 20);
    buf.writeUInt32LE(spec.characteristics >>> 0, off + 36);
    if (spec.rawBytes.length > 0) {
      spec.rawBytes.copy(buf, sectionOffsets[i]);
    }
  }

  if (injectUpxMagic) {
    Buffer.from('UPX!', 'ascii').copy(buf, 0x48);
  }

  return buf;
}

// ===========================================================================
// 1. WXT Extension Artifact & Source Alignment
// ===========================================================================
test('WXT built MV3 artifacts and extension source align with org.velocitydm.nmh and Firefox Gecko ID', () => {
  const extDir = path.join(REPO_ROOT, 'browser-extension');
  const wxt = inspectWxtExtensionArtifacts(extDir);

  assert.equal(wxt.ok, true, `WXT issues: ${wxt.issues.join('; ')}`);
  assert.equal(wxt.firefoxGeckoId, VALID_FIREFOX_ID);

  const nmSource = readRepoFile('browser-extension', 'utils', 'native-messaging.ts');
  assert.match(nmSource, /NATIVE_HOST_NAME\s*=\s*'org\.velocitydm\.nmh'/);
});

// ===========================================================================
// 2. Explicit Stable Chromium & Firefox ID Fail-Closed Validation
// ===========================================================================
test('validates explicit stable Chromium [a-p]{32} and Firefox Gecko IDs and fails closed on invalid inputs', () => {
  assert.deepEqual(
    validateChromiumExtensionIds(`${VALID_CHROMIUM_ID_A}, ${VALID_CHROMIUM_ID_B}, ${VALID_CHROMIUM_ID_A}`),
    [VALID_CHROMIUM_ID_A, VALID_CHROMIUM_ID_B],
  );

  for (const badId of [
    '',
    '   ',
    '*',
    'REPLACE_ME',
    'ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP', // uppercase rejected
    'abcdefghijklmno', // too short
    `${VALID_CHROMIUM_ID_A}a`, // length 33
    'qbcdefghijklmnopabcdefghijklmnop', // 'q' outside [a-p]
    '0bcdefghijklmnopabcdefghijklmnop', // digit outside [a-p]
    `chrome-extension://${VALID_CHROMIUM_ID_A}/`, // full origin instead of ID
  ]) {
    assert.throws(
      () => validateChromiumExtensionIds(badId),
      (err) => err instanceof InstallerContractError,
      `Expected failure for Chromium ID "${badId}"`,
    );
  }

  assert.deepEqual(validateFirefoxExtensionIds(VALID_FIREFOX_ID), [VALID_FIREFOX_ID]);
  assert.deepEqual(
    validateFirefoxExtensionIds('{12345678-1234-4123-8123-123456789abc}'),
    ['{12345678-1234-4123-8123-123456789abc}'],
  );

  for (const badFirefoxId of [
    '',
    '*',
    'not-an-id',
    'velocitydm@localhost',
    'bad id@velocitydm.org',
    'velocitydm@velocitydm.org"',
    '{not-a-valid-guid}',
  ]) {
    assert.throws(
      () => validateFirefoxExtensionIds(badFirefoxId),
      (err) => err instanceof InstallerContractError,
      `Expected failure for Firefox ID "${badFirefoxId}"`,
    );
  }

  // Fail closed in planPerUserInstall when required IDs or browsers are missing
  assert.throws(
    () =>
      planPerUserInstall({
        installDir: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\VelocityDM',
        browsers: ['chrome'],
      }),
    (err) => err instanceof InstallerContractError && err.code === 'MISSING_CHROMIUM_ID',
  );

  assert.throws(
    () =>
      planPerUserInstall({
        installDir: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\VelocityDM',
        browsers: ['firefox'],
        chromiumExtensionIds: [VALID_CHROMIUM_ID_A],
      }),
    (err) => err instanceof InstallerContractError && err.code === 'MISSING_FIREFOX_ID',
  );

  assert.throws(
    () =>
      planPerUserInstall({
        installDir: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\VelocityDM',
        browsers: [],
        chromiumExtensionIds: [VALID_CHROMIUM_ID_A],
        firefoxExtensionIds: [VALID_FIREFOX_ID],
      }),
    (err) => err instanceof InstallerContractError && err.code === 'MISSING_BROWSERS',
  );

  assert.throws(
    () =>
      planPerUserInstall({
        installDir: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\VelocityDM',
        browsers: ['chrome', 'safari'],
        chromiumExtensionIds: [VALID_CHROMIUM_ID_A],
      }),
    (err) => err instanceof InstallerContractError && err.code === 'UNSUPPORTED_BROWSER',
  );
});

// ===========================================================================
// 3. Exact org.velocitydm.nmh Manifest Rendering & Windows Path JSON Escaping
// ===========================================================================
test('renders exact Chromium & Firefox org.velocitydm.nmh manifests with properly escaped absolute velocity-nmh.exe path', () => {
  const chromeTemplate = readRepoFile('installer', 'nmh-chrome.json.hbs');
  const firefoxTemplate = readRepoFile('installer', 'nmh-firefox.json.hbs');
  const trickyPath = 'C:\\Users\\Alice (Dev)\\AppData\\Local\\Programs\\VelocityDM\\velocity-nmh.exe';

  assert.equal(
    escapeJsonStringValue(trickyPath),
    'C:\\\\Users\\\\Alice (Dev)\\\\AppData\\\\Local\\\\Programs\\\\VelocityDM\\\\velocity-nmh.exe',
  );

  const chrom = buildChromiumManifest({
    nmhExePath: trickyPath,
    chromiumExtensionIds: [VALID_CHROMIUM_ID_A, VALID_CHROMIUM_ID_B],
    templateText: chromeTemplate,
  });

  assert.ok(
    chrom.jsonText.includes('"path": "C:\\\\Users\\\\Alice (Dev)\\\\AppData\\\\Local\\\\Programs\\\\VelocityDM\\\\velocity-nmh.exe"'),
  );
  assert.deepEqual(chrom.parsed, {
    name: NATIVE_HOST_NAME,
    description: 'VelocityDM Native Messaging Host',
    path: trickyPath,
    type: 'stdio',
    allowed_origins: [
      `chrome-extension://${VALID_CHROMIUM_ID_A}/`,
      `chrome-extension://${VALID_CHROMIUM_ID_B}/`,
    ],
  });

  const ff = buildFirefoxManifest({
    nmhExePath: trickyPath,
    firefoxExtensionIds: [VALID_FIREFOX_ID],
    templateText: firefoxTemplate,
  });

  assert.ok(
    ff.jsonText.includes('"path": "C:\\\\Users\\\\Alice (Dev)\\\\AppData\\\\Local\\\\Programs\\\\VelocityDM\\\\velocity-nmh.exe"'),
  );
  assert.deepEqual(ff.parsed, {
    name: NATIVE_HOST_NAME,
    description: 'VelocityDM Native Messaging Host',
    path: trickyPath,
    type: 'stdio',
    allowed_extensions: [VALID_FIREFOX_ID],
  });

  // Reject relative paths, traversal, quotes, and wrong executable names
  for (const badPath of [
    'velocity-nmh.exe',
    '.\\velocity-nmh.exe',
    'C:\\Users\\Alice\\..\\velocity-nmh.exe',
    'C:\\Users\\Alice\\VelocityDM.exe',
    'C:\\Users\\Alice\\cmd.exe',
    'C:\\Users\\Alice"bad\\velocity-nmh.exe',
  ]) {
    assert.throws(
      () => validateAbsoluteNmhExePath(badPath),
      (err) => err instanceof InstallerContractError && err.code === 'INVALID_NMH_PATH',
      `Expected path rejection for "${badPath}"`,
    );
  }
});

// ===========================================================================
// 4. Ownership Verification, Sibling Preservation & Clean Uninstall
// ===========================================================================
test('installs requested HKCU keys only, verifies ownership before overwrite/delete, preserves unrelated siblings, and cleanly uninstalls', () => {
  const env = createInMemoryWindowsEnv();
  const installDir = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\VelocityDM';
  const chromeTemplate = readRepoFile('installer', 'nmh-chrome.json.hbs');
  const firefoxTemplate = readRepoFile('installer', 'nmh-firefox.json.hbs');

  // Seed unrelated sibling registrations and an unrelated user file in installDir
  const unrelatedChromeKey = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.example.unrelated';
  const unrelatedFirefoxKey = 'HKCU\\Software\\Mozilla\\NativeMessagingHosts\\org.example.other';
  env.registry.setDefaultValue(unrelatedChromeKey, 'C:\\OtherApp\\unrelated-chrome.json');
  env.registry.setDefaultValue(unrelatedFirefoxKey, 'C:\\OtherApp\\unrelated-firefox.json');
  env.fs.writeFile(`${installDir}\\user-notes.txt`, 'keep me');

  // Install ONLY for chrome, edge, firefox (not coccoc or brave)
  const plan = planPerUserInstall({
    installDir,
    browsers: ['chrome', 'edge', 'firefox'],
    chromiumExtensionIds: [VALID_CHROMIUM_ID_A],
    firefoxExtensionIds: [VALID_FIREFOX_ID],
    chromeTemplateText: chromeTemplate,
    firefoxTemplateText: firefoxTemplate,
  });

  const installed = applyOwnedInstall(plan, env);
  assert.equal(installed.installedManifests.length, 2);
  assert.equal(installed.registeredKeys.length, 3);

  assert.equal(
    env.registry.getDefaultValue(BROWSER_REGISTRY_TARGETS.chrome.hkcuKey),
    `${installDir}\\nmh\\org.velocitydm.nmh.chromium.json`,
  );
  assert.equal(
    env.registry.getDefaultValue(BROWSER_REGISTRY_TARGETS.edge.hkcuKey),
    `${installDir}\\nmh\\org.velocitydm.nmh.chromium.json`,
  );
  assert.equal(
    env.registry.getDefaultValue(BROWSER_REGISTRY_TARGETS.firefox.hkcuKey),
    `${installDir}\\nmh\\org.velocitydm.nmh.firefox.json`,
  );
  assert.equal(env.registry.hasKey(BROWSER_REGISTRY_TARGETS.coccoc.hkcuKey), false);
  assert.equal(env.registry.hasKey(BROWSER_REGISTRY_TARGETS.brave.hkcuKey), false);

  // Re-install / upgrade to a new per-user directory succeeds because ownership ledger matches
  const upgradedDir = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\VelocityDM-v1';
  const upgradePlan = planPerUserInstall({
    installDir: upgradedDir,
    browsers: ['chrome', 'edge', 'firefox'],
    chromiumExtensionIds: [VALID_CHROMIUM_ID_A],
    firefoxExtensionIds: [VALID_FIREFOX_ID],
    chromeTemplateText: chromeTemplate,
    firefoxTemplateText: firefoxTemplate,
  });
  applyOwnedInstall(upgradePlan, env);
  assert.equal(
    env.registry.getDefaultValue(BROWSER_REGISTRY_TARGETS.chrome.hkcuKey),
    `${upgradedDir}\\nmh\\org.velocitydm.nmh.chromium.json`,
  );

  // Clean uninstall removes ONLY our owned keys and exact manifest files
  const uninstalled = applyOwnedUninstall({ installDir: upgradedDir }, env);
  assert.equal(uninstalled.removedKeys.length, 3);
  assert.equal(uninstalled.preservedForeignKeys.length, 0);
  assert.equal(env.registry.hasKey(BROWSER_REGISTRY_TARGETS.chrome.hkcuKey), false);
  assert.equal(env.registry.hasKey(BROWSER_REGISTRY_TARGETS.edge.hkcuKey), false);
  assert.equal(env.registry.hasKey(BROWSER_REGISTRY_TARGETS.firefox.hkcuKey), false);
  assert.equal(env.registry.hasKey(OWNERSHIP_REG_KEY), false);
  assert.equal(env.fs.exists(`${upgradedDir}\\nmh\\org.velocitydm.nmh.chromium.json`), false);
  assert.equal(env.fs.exists(`${upgradedDir}\\nmh\\org.velocitydm.nmh.firefox.json`), false);

  // Unrelated siblings and unrelated user files are completely preserved
  assert.equal(env.registry.getDefaultValue(unrelatedChromeKey), 'C:\\OtherApp\\unrelated-chrome.json');
  assert.equal(env.registry.getDefaultValue(unrelatedFirefoxKey), 'C:\\OtherApp\\unrelated-firefox.json');
  assert.equal(env.fs.readFileIfExists(`${installDir}\\user-notes.txt`), 'keep me');
});

test('refuses to overwrite or delete foreign/non-product HKCU org.velocitydm.nmh entries (atomic fail-closed)', () => {
  const env = createInMemoryWindowsEnv();
  const installDir = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\VelocityDM';
  const foreignPath = 'C:\\ThirdPartyTool\\custom-nmh.json';
  env.registry.setDefaultValue(BROWSER_REGISTRY_TARGETS.firefox.hkcuKey, foreignPath);

  const plan = planPerUserInstall({
    installDir,
    browsers: ['chrome', 'firefox'],
    chromiumExtensionIds: [VALID_CHROMIUM_ID_A],
    firefoxExtensionIds: [VALID_FIREFOX_ID],
  });

  // Must fail atomically BEFORE touching Chrome or writing any manifest files
  assert.throws(
    () => applyOwnedInstall(plan, env),
    (err) => err instanceof InstallerContractError && err.code === 'OWNERSHIP_CONFLICT',
  );
  assert.equal(env.registry.hasKey(BROWSER_REGISTRY_TARGETS.chrome.hkcuKey), false);
  assert.equal(env.registry.getDefaultValue(BROWSER_REGISTRY_TARGETS.firefox.hkcuKey), foreignPath);
  assert.equal(env.fs.listFiles().length, 0);

  // Now install Chrome only, then externally hijack Chrome's key and verify uninstall preserves foreign key
  const chromeOnlyPlan = planPerUserInstall({
    installDir,
    browsers: ['chrome'],
    chromiumExtensionIds: [VALID_CHROMIUM_ID_A],
  });
  applyOwnedInstall(chromeOnlyPlan, env);
  env.registry.setDefaultValue(BROWSER_REGISTRY_TARGETS.chrome.hkcuKey, 'C:\\OtherVendor\\nmh.json');

  const uninst = applyOwnedUninstall({ installDir }, env);
  assert.equal(uninst.removedKeys.length, 0);
  assert.equal(uninst.preservedForeignKeys.length, 2);
  assert.equal(
    env.registry.getDefaultValue(BROWSER_REGISTRY_TARGETS.chrome.hkcuKey),
    'C:\\OtherVendor\\nmh.json',
  );
  assert.equal(
    env.registry.getDefaultValue(BROWSER_REGISTRY_TARGETS.firefox.hkcuKey),
    foreignPath,
  );
  assert.equal(env.fs.exists(`${installDir}\\nmh\\org.velocitydm.nmh.chromium.json`), false);
});

// ===========================================================================
// 5. Static Contract Regression: Tauri Windows Overlay & NSIS Source Files
// ===========================================================================
test('Tauri Windows overlay and NSIS source files enforce per-user, no-elevation, no-UPX, no-HKLM, and ownership hooks', () => {
  const winConfRaw = readRepoFile('src-tauri', 'tauri.windows.conf.json');
  const winConf = JSON.parse(winConfRaw);

  assert.deepEqual(winConf.bundle.targets, ['nsis']);
  assert.equal(winConf.bundle.windows.nsis.installMode, 'currentUser');
  assert.equal(winConf.bundle.windows.nsis.installerHooks, '../installer/windows-hooks.nsh');
  assert.equal(winConf.bundle.windows.certificateThumbprint, null);
  assert.equal(winConf.bundle.windows.timestampUrl, '');
  assert.equal(winConf.bundle.externalBin, undefined, 'Core team supplies sidecars; overlay must not break Wave 0 build');

  // Verify referenced installerHooks and licenseFile exist
  const resolvedHooks = path.resolve(REPO_ROOT, 'src-tauri', winConf.bundle.windows.nsis.installerHooks);
  const resolvedLicense = path.resolve(REPO_ROOT, 'src-tauri', winConf.bundle.licenseFile);
  assert.equal(fs.existsSync(resolvedHooks), true);
  assert.equal(fs.existsSync(resolvedLicense), true);

  const hooksNsh = readRepoFile('installer', 'windows-hooks.nsh');
  const hooksNsi = readRepoFile('installer', 'windows-hooks.nsi');
  const perUserPlan = readRepoFile('installer', 'per-user-plan.nsi');

  assert.match(hooksNsi, /!include\s+"windows-hooks\.nsh"/);

  // Strip NSIS comment lines (leading ';') before checking forbidden directives
  const stripComments = (src) =>
    src
      .split(/\r?\n/)
      .filter((line) => !/^\s*;/.test(line))
      .join('\n');

  const nshCode = stripComments(hooksNsh);
  const planCode = stripComments(perUserPlan);

  for (const [name, code] of [
    ['windows-hooks.nsh', nshCode],
    ['per-user-plan.nsi', planCode],
  ]) {
    assert.doesNotMatch(code, /\bHKLM\b|\bHKEY_LOCAL_MACHINE\b/i, `${name} must NEVER write/delete HKLM`);
    assert.doesNotMatch(code, /RequestExecutionLevel\s+(admin|highest)/i, `${name} must NEVER request elevation`);
    assert.doesNotMatch(code, /requireAdministrator|highestAvailable/i, `${name} must NEVER request elevation`);
    assert.doesNotMatch(code, /\bUPX\b/i, `${name} must NEVER invoke UPX`);
    assert.doesNotMatch(code, /\bRMDir\s+\/r\b/i, `${name} must NEVER use recursive RMDir /r`);
  }

  // Required Tauri v2 NSIS hook macros
  for (const macro of [
    'NSIS_HOOK_PREINSTALL',
    'NSIS_HOOK_POSTINSTALL',
    'NSIS_HOOK_PREUNINSTALL',
    'NSIS_HOOK_POSTUNINSTALL',
  ]) {
    assert.match(nshCode, new RegExp(`!macro\\s+${macro}\\b`));
  }

  // Exact HKCU paths for all 5 browsers + ownership ReadRegStr guards
  for (const regPath of [
    'Software\\Google\\Chrome\\NativeMessagingHosts\\org.velocitydm.nmh',
    'Software\\Microsoft\\Edge\\NativeMessagingHosts\\org.velocitydm.nmh',
    'Software\\CocCoc\\Browser\\NativeMessagingHosts\\org.velocitydm.nmh',
    'Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\org.velocitydm.nmh',
    'Software\\Mozilla\\NativeMessagingHosts\\org.velocitydm.nmh',
  ]) {
    assert.ok(nshCode.includes(regPath), `windows-hooks.nsh missing HKCU path ${regPath}`);
  }
  assert.match(nshCode, /ReadRegStr\s+\$0\s+HKCU/);
  assert.match(nshCode, /VELOCITYDM_ESCAPE_JSON/);

  // Standalone per-user NSIS plan checks
  assert.match(planCode, /RequestExecutionLevel\s+user/);
  assert.match(planCode, /InstallDir\s+"\$LOCALAPPDATA\\Programs\\\$\{VELOCITYDM_APP_NAME\}"/);
  assert.match(planCode, /SetShellVarContext\s+current/);
  assert.match(planCode, /VIProductVersion/);
  assert.match(planCode, /VIAddVersionKey\s+\/LANG=1033\s+"ProductName"\s+"VelocityDM"/);
  assert.match(planCode, /VIAddVersionKey\s+\/LANG=1033\s+"LegalCopyright"/);
});

// ===========================================================================
// 6. PE Metadata & Packer Auditor Unit Tests (In-Memory Synthetic Buffers ONLY)
// ===========================================================================
test('PE auditor passes clean in-memory synthetic PE32+ and records SHA-256 checksum', () => {
  const cleanBuf = buildSyntheticPe32Plus();
  const audit = auditPeBuffer(cleanBuf, {
    artifactName: 'synthetic-unit-fixture.exe',
    expectedProductName: 'VelocityDM',
    expectedCopyrightContains: 'MIT',
    expectedVersion: '1.0.0',
    expectedOriginalFilename: 'VelocityDM.exe',
  });

  assert.equal(audit.passed, true, `Unexpected failures: ${audit.failures.join('; ')}`);
  assert.match(audit.sha256, /^[0-9a-f]{64}$/);
  assert.equal(audit.machine, 'x64');
  assert.deepEqual(audit.manifest.levels, ['asInvoker']);
  assert.equal(audit.versionInfo.strings.ProductName, 'VelocityDM');
});

test('PE auditor FAILS on missing or unexpected VersionInfo', () => {
  const missingVer = buildSyntheticPe32Plus({ versionBlob: null });
  const r1 = auditPeBuffer(missingVer, { expectedProductName: 'VelocityDM' });
  assert.equal(r1.passed, false);
  assert.ok(r1.failures.some((f) => f.includes('RT_VERSION')));

  const wrongProduct = buildSyntheticPe32Plus({
    versionBlob: buildSyntheticVersionInfoBlob({
      strings: {
        ProductName: 'OtherApp',
        FileDescription: 'Wrong',
        LegalCopyright: 'Proprietary',
        FileVersion: '0.0.0.0',
        ProductVersion: '0.1.0.0',
        OriginalFilename: 'wrong.exe',
      },
    }),
  });
  const r2 = auditPeBuffer(wrongProduct, {
    expectedProductName: 'VelocityDM',
    expectedCopyrightContains: 'MIT',
    expectedVersion: '1.0.0',
    expectedOriginalFilename: 'VelocityDM.exe',
  });
  assert.equal(r2.passed, false);
  assert.ok(r2.failures.some((f) => f.includes('ProductName')));
  assert.ok(r2.failures.some((f) => f.includes('LegalCopyright')));
  assert.ok(r2.failures.some((f) => f.includes('FileVersion')));
  assert.ok(r2.failures.some((f) => f.includes('OriginalFilename')));
});

test('PE auditor FAILS when requestedExecutionLevel != asInvoker, uiAccess=true, or manifest is missing', () => {
  const noManifest = buildSyntheticPe32Plus({ manifestXml: null });
  const rMissing = auditPeBuffer(noManifest);
  assert.equal(rMissing.passed, false);
  assert.ok(rMissing.failures.some((f) => f.includes('RT_MANIFEST')));

  for (const level of ['requireAdministrator', 'highestAvailable']) {
    const elevated = buildSyntheticPe32Plus({
      manifestXml: `<assembly><trustInfo><security><requestedPrivileges><requestedExecutionLevel level="${level}" uiAccess="false"/></requestedPrivileges></security></trustInfo></assembly>`,
    });
    const res = auditPeBuffer(elevated);
    assert.equal(res.passed, false);
    assert.ok(res.failures.some((f) => f.includes(level)));
  }

  const uiAccessTrue = buildSyntheticPe32Plus({
    manifestXml: '<assembly><trustInfo><security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="true"/></requestedPrivileges></security></trustInfo></assembly>',
  });
  const rUi = auditPeBuffer(uiAccessTrue);
  assert.equal(rUi.passed, false);
  assert.ok(rUi.failures.some((f) => f.includes('uiAccess="true"')));
});

test('PE auditor FAILS on packed sections (UPX0/UPX1, UPX! magic, RWX, zero-raw-exec, high-entropy code)', () => {
  // Known packer section name UPX0
  const upxSec = buildSyntheticPe32Plus({ textSectionName: 'UPX0' });
  const rUpxSec = auditPeBuffer(upxSec);
  assert.equal(rUpxSec.passed, false);
  assert.ok(rUpxSec.failures.some((f) => f.includes('UPX0')));

  // Raw UPX! magic bytes
  const upxMagic = buildSyntheticPe32Plus({ injectUpxMagic: true });
  const rMagic = auditPeBuffer(upxMagic);
  assert.equal(rMagic.passed, false);
  assert.ok(rMagic.failures.some((f) => f.includes('UPX!')));

  // RWX writable+executable section
  const rwx = buildSyntheticPe32Plus({
    textCharacteristics: IMAGE_SCN_MEM_EXECUTE | IMAGE_SCN_MEM_WRITE,
  });
  const rRwx = auditPeBuffer(rwx);
  assert.equal(rRwx.passed, false);
  assert.ok(rRwx.failures.some((f) => f.includes('RWX')));

  // Zero-raw-size executable section (classic UPX unpacker stub)
  const zeroRaw = buildSyntheticPe32Plus({
    textBytes: Buffer.alloc(0),
    textVirtualSize: 0x2000,
    textCharacteristics: IMAGE_SCN_MEM_EXECUTE,
  });
  const rZero = auditPeBuffer(zeroRaw);
  assert.equal(rZero.passed, false);
  assert.ok(rZero.failures.some((f) => f.includes('zero-raw-size')));

  // High-entropy executable section (deterministic PRNG full-alphabet bytes -> entropy ~7.99)
  const highEntropyBytes = Buffer.alloc(4096);
  let seed = 0x12345678;
  for (let i = 0; i < highEntropyBytes.length; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    highEntropyBytes[i] = (seed >>> 24) & 0xff;
  }
  const packedCode = buildSyntheticPe32Plus({ textBytes: highEntropyBytes });
  const rEntropy = auditPeBuffer(packedCode);
  assert.equal(rEntropy.passed, false);
  assert.ok(rEntropy.failures.some((f) => f.includes('high-entropy')));
});

// ===========================================================================
// 7. E2E Product Runtime Gate Explicit BLOCKED State Contract
// ===========================================================================
test('product runtime gate reports explicit BLOCKED state (exit code 2) when actual Core v1.0 artifacts are absent', () => {
  const result = evaluateProductRuntimeGate({
    repoRoot: REPO_ROOT,
    browsers: ['chrome', 'edge', 'coccoc', 'brave', 'firefox'],
    chromiumExtensionIds: [VALID_CHROMIUM_ID_A],
    firefoxExtensionIds: [VALID_FIREFOX_ID],
  });

  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.exitCode, EXIT_BLOCKED);
  assert.equal(result.passed, false);
  assert.equal(result.wxtArtifacts.ok, true);
  assert.ok(result.missingPrerequisites.some((m) => m.includes('VelocityDM.exe')));
  assert.ok(result.missingPrerequisites.some((m) => m.includes('velocity-nmh.exe')));
  assert.ok(result.missingPrerequisites.some((m) => m.includes('NSIS installer')));
});

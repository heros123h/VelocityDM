/**
 * VelocityDM Native Messaging Host (org.velocitydm.nmh) manifest generator,
 * WXT extension artifact cross-checker, and ownership-verified HKCU installer
 * planner/executor.
 *
 * Security & correctness invariants:
 * - Per-user HKCU ONLY (never HKLM, never elevation).
 * - Explicit stable Chromium ([a-p]{32}) and Firefox Gecko ID inputs required;
 *   missing, empty, placeholder, or wildcard inputs fail closed.
 * - Absolute, RFC 8259 JSON-escaped path to velocity-nmh.exe only.
 * - Ownership verification before rewriting or deleting HKCU entries; preserves
 *   foreign entries and all unrelated sibling registrations.
 * - Zero dependency on private browser profiles or signing material.
 */

import fs from 'node:fs';
import path from 'node:path';

export const NATIVE_HOST_NAME = 'org.velocitydm.nmh';
export const NATIVE_HOST_DESCRIPTION = 'VelocityDM Native Messaging Host';
export const NMH_EXE_NAME = 'velocity-nmh.exe';
export const NMH_SUBDIR = 'nmh';
export const NMH_CHROMIUM_FILENAME = 'org.velocitydm.nmh.chromium.json';
export const NMH_FIREFOX_FILENAME = 'org.velocitydm.nmh.firefox.json';
export const NMH_STATE_FILENAME = 'org.velocitydm.nmh.install-state.json';
export const OWNERSHIP_REG_KEY = 'HKCU\\Software\\VelocityDM\\Installer\\NativeMessaging';

export const BROWSER_REGISTRY_TARGETS = Object.freeze({
  chrome: Object.freeze({
    id: 'chrome',
    family: 'chromium',
    hkcuParentKey: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts',
    hkcuKey: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\org.velocitydm.nmh',
    manifestFileName: NMH_CHROMIUM_FILENAME,
  }),
  edge: Object.freeze({
    id: 'edge',
    family: 'chromium',
    hkcuParentKey: 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts',
    hkcuKey: 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\org.velocitydm.nmh',
    manifestFileName: NMH_CHROMIUM_FILENAME,
  }),
  coccoc: Object.freeze({
    id: 'coccoc',
    family: 'chromium',
    hkcuParentKey: 'HKCU\\Software\\CocCoc\\Browser\\NativeMessagingHosts',
    hkcuKey: 'HKCU\\Software\\CocCoc\\Browser\\NativeMessagingHosts\\org.velocitydm.nmh',
    manifestFileName: NMH_CHROMIUM_FILENAME,
  }),
  brave: Object.freeze({
    id: 'brave',
    family: 'chromium',
    hkcuParentKey: 'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts',
    hkcuKey: 'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\org.velocitydm.nmh',
    manifestFileName: NMH_CHROMIUM_FILENAME,
  }),
  firefox: Object.freeze({
    id: 'firefox',
    family: 'firefox',
    hkcuParentKey: 'HKCU\\Software\\Mozilla\\NativeMessagingHosts',
    hkcuKey: 'HKCU\\Software\\Mozilla\\NativeMessagingHosts\\org.velocitydm.nmh',
    manifestFileName: NMH_FIREFOX_FILENAME,
  }),
});

export const SUPPORTED_BROWSERS = Object.freeze(Object.keys(BROWSER_REGISTRY_TARGETS));

const CHROMIUM_ID_RE = /^[a-p]{32}$/;
const FIREFOX_EMAIL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const FIREFOX_GUID_ID_RE = /^\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const WINDOWS_ABS_DRIVE_RE = /^[A-Za-z]:\\/;

export class InstallerContractError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'InstallerContractError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export function normalizeWindowsPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return '';
  }
  const trimmed = rawPath.trim();
  const replaced = trimmed.replace(/\//g, '\\').replace(/\\{2,}/g, '\\');
  if (replaced.length > 3 && replaced.endsWith('\\')) {
    return replaced.slice(0, -1);
  }
  return replaced;
}

export function normalizeWindowsPathForCompare(rawPath) {
  return normalizeWindowsPath(rawPath).toLowerCase();
}

export function joinWindowsPath(...segments) {
  if (segments.length === 0) {
    return '';
  }
  let out = normalizeWindowsPath(segments[0]);
  for (let i = 1; i < segments.length; i += 1) {
    const seg = String(segments[i]).replace(/\//g, '\\').replace(/^\\+/, '').replace(/\\+$/, '');
    if (seg.length === 0) {
      continue;
    }
    out = out.endsWith('\\') ? `${out}${seg}` : `${out}\\${seg}`;
  }
  return out;
}

export function validateAbsoluteWindowsDir(rawDir, label = 'installDir') {
  if (typeof rawDir !== 'string' || rawDir.trim().length === 0) {
    throw new InstallerContractError('INVALID_INSTALL_DIR', `${label} is required and must be an absolute Windows path.`);
  }
  if (CONTROL_CHAR_RE.test(rawDir) || rawDir.includes('"')) {
    throw new InstallerContractError('INVALID_INSTALL_DIR', `${label} contains forbidden control characters or quotes.`);
  }
  const normalized = normalizeWindowsPath(rawDir);
  if (!WINDOWS_ABS_DRIVE_RE.test(normalized)) {
    throw new InstallerContractError(
      'INVALID_INSTALL_DIR',
      `${label} must start with an absolute Windows drive prefix (e.g. C:\\Users\\...): received "${rawDir}".`,
    );
  }
  const parts = normalized.slice(3).split('\\').filter(Boolean);
  if (parts.length === 0) {
    throw new InstallerContractError('INVALID_INSTALL_DIR', `${label} cannot be a bare drive root.`);
  }
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new InstallerContractError('INVALID_INSTALL_DIR', `${label} must not contain relative path segments (. or ..).`);
    }
  }
  return normalized;
}

export function validateAbsoluteNmhExePath(rawExePath) {
  if (typeof rawExePath !== 'string' || rawExePath.trim().length === 0) {
    throw new InstallerContractError('INVALID_NMH_PATH', 'velocity-nmh.exe path is required.');
  }
  if (CONTROL_CHAR_RE.test(rawExePath) || rawExePath.includes('"')) {
    throw new InstallerContractError('INVALID_NMH_PATH', 'velocity-nmh.exe path contains forbidden characters.');
  }
  const normalized = normalizeWindowsPath(rawExePath);
  if (!WINDOWS_ABS_DRIVE_RE.test(normalized)) {
    throw new InstallerContractError(
      'INVALID_NMH_PATH',
      `velocity-nmh.exe path must be an absolute Windows path: received "${rawExePath}".`,
    );
  }
  const segments = normalized.slice(3).split('\\').filter(Boolean);
  if (segments.length === 0) {
    throw new InstallerContractError('INVALID_NMH_PATH', 'velocity-nmh.exe path is missing executable filename.');
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      throw new InstallerContractError('INVALID_NMH_PATH', 'velocity-nmh.exe path must not contain traversal segments.');
    }
  }
  const fileName = segments[segments.length - 1];
  if (fileName.toLowerCase() !== NMH_EXE_NAME) {
    throw new InstallerContractError(
      'INVALID_NMH_PATH',
      `Native Messaging host executable must be named "${NMH_EXE_NAME}", got "${fileName}".`,
    );
  }
  return normalized;
}

export function isValidChromiumExtensionId(value) {
  return typeof value === 'string' && CHROMIUM_ID_RE.test(value);
}

export function validateChromiumExtensionIds(ids) {
  const list = typeof ids === 'string'
    ? ids.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
    : Array.isArray(ids)
      ? ids
      : null;

  if (!list || list.length === 0) {
    throw new InstallerContractError(
      'MISSING_CHROMIUM_ID',
      'Explicit stable Chromium extension ID(s) matching ^[a-p]{32}$ are required (fail closed).',
    );
  }

  const deduped = [];
  const seen = new Set();
  for (const raw of list) {
    if (!isValidChromiumExtensionId(raw)) {
      throw new InstallerContractError(
        'INVALID_CHROMIUM_ID',
        `Invalid Chromium extension ID "${String(raw)}": must match ^[a-p]{32}$ with no wildcards or placeholders.`,
      );
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      deduped.push(raw);
    }
  }
  return deduped;
}

export function isValidFirefoxAddonId(value) {
  if (typeof value !== 'string' || value.length < 5 || value.length > 128) {
    return false;
  }
  if (CONTROL_CHAR_RE.test(value) || /[\s*"'\\/]/.test(value)) {
    return false;
  }
  return FIREFOX_EMAIL_ID_RE.test(value) || FIREFOX_GUID_ID_RE.test(value);
}

export function validateFirefoxExtensionIds(ids) {
  const list = typeof ids === 'string'
    ? ids.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
    : Array.isArray(ids)
      ? ids
      : null;

  if (!list || list.length === 0) {
    throw new InstallerContractError(
      'MISSING_FIREFOX_ID',
      'Explicit stable Firefox Gecko add-on ID is required (fail closed).',
    );
  }

  const deduped = [];
  const seen = new Set();
  for (const raw of list) {
    if (!isValidFirefoxAddonId(raw)) {
      throw new InstallerContractError(
        'INVALID_FIREFOX_ID',
        `Invalid Firefox add-on ID "${String(raw)}": must be a valid Gecko email-style ID (e.g. velocitydm@velocitydm.org) or {GUID}.`,
      );
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      deduped.push(raw);
    }
  }
  return deduped;
}

export function validateRequestedBrowsers(browsers) {
  const list = typeof browsers === 'string'
    ? browsers.split(',').map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0)
    : Array.isArray(browsers)
      ? browsers.map((s) => (typeof s === 'string' ? s.trim().toLowerCase() : ''))
      : null;

  if (!list || list.length === 0) {
    throw new InstallerContractError(
      'MISSING_BROWSERS',
      `Explicit target browser list is required (subset of ${SUPPORTED_BROWSERS.join(', ')}).`,
    );
  }

  const deduped = [];
  const seen = new Set();
  for (const browser of list) {
    if (!Object.prototype.hasOwnProperty.call(BROWSER_REGISTRY_TARGETS, browser)) {
      throw new InstallerContractError(
        'UNSUPPORTED_BROWSER',
        `Unsupported browser "${browser}". Supported browsers: ${SUPPORTED_BROWSERS.join(', ')}.`,
      );
    }
    if (!seen.has(browser)) {
      seen.add(browser);
      deduped.push(browser);
    }
  }
  return deduped;
}

/**
 * Escapes raw string content for embedding inside a JSON string literal
 * ("{{{...}}}") in Handlebars templates per RFC 8259.
 */
export function escapeJsonStringValue(value) {
  return JSON.stringify(String(value)).slice(1, -1);
}

export function renderManifestTemplate(templateText, replacements) {
  let rendered = templateText;
  for (const [key, value] of Object.entries(replacements)) {
    const token = `{{{${key}}}}`;
    rendered = rendered.split(token).join(value);
  }
  if (/\{\{\{?[^}]+\}\}?\}/.test(rendered)) {
    throw new InstallerContractError('UNRESOLVED_TEMPLATE_TOKEN', 'Unresolved template placeholder remained in NMH manifest.');
  }
  return rendered;
}

export function buildChromiumManifest({ nmhExePath, chromiumExtensionIds, templateText = undefined }) {
  const validPath = validateAbsoluteNmhExePath(nmhExePath);
  const validIds = validateChromiumExtensionIds(chromiumExtensionIds);
  const allowedOrigins = validIds.map((id) => `chrome-extension://${id}/`);

  let jsonText;
  if (typeof templateText === 'string') {
    const allowedOriginsJsonList = allowedOrigins.map((origin) => `    ${JSON.stringify(origin)}`).join(',\n');
    jsonText = renderManifestTemplate(templateText, {
      nmhExePathJsonEscaped: escapeJsonStringValue(validPath),
      allowedOriginsJsonList,
    });
  } else {
    jsonText = `${JSON.stringify(
      {
        name: NATIVE_HOST_NAME,
        description: NATIVE_HOST_DESCRIPTION,
        path: validPath,
        type: 'stdio',
        allowed_origins: allowedOrigins,
      },
      null,
      2,
    )}\n`;
  }

  const parsed = JSON.parse(jsonText);
  if (
    parsed.name !== NATIVE_HOST_NAME ||
    parsed.type !== 'stdio' ||
    parsed.path !== validPath ||
    !Array.isArray(parsed.allowed_origins) ||
    parsed.allowed_origins.length !== allowedOrigins.length ||
    parsed.allowed_extensions !== undefined
  ) {
    throw new InstallerContractError('MANIFEST_ROUNDTRIP_FAILED', 'Rendered Chromium NMH manifest failed contract verification.');
  }

  return { jsonText, parsed };
}

export function buildFirefoxManifest({ nmhExePath, firefoxExtensionIds, templateText = undefined }) {
  const validPath = validateAbsoluteNmhExePath(nmhExePath);
  const validIds = validateFirefoxExtensionIds(firefoxExtensionIds);

  let jsonText;
  if (typeof templateText === 'string') {
    const allowedExtensionsJsonList = validIds.map((id) => `    ${JSON.stringify(id)}`).join(',\n');
    jsonText = renderManifestTemplate(templateText, {
      nmhExePathJsonEscaped: escapeJsonStringValue(validPath),
      allowedExtensionsJsonList,
    });
  } else {
    jsonText = `${JSON.stringify(
      {
        name: NATIVE_HOST_NAME,
        description: NATIVE_HOST_DESCRIPTION,
        path: validPath,
        type: 'stdio',
        allowed_extensions: validIds,
      },
      null,
      2,
    )}\n`;
  }

  const parsed = JSON.parse(jsonText);
  if (
    parsed.name !== NATIVE_HOST_NAME ||
    parsed.type !== 'stdio' ||
    parsed.path !== validPath ||
    !Array.isArray(parsed.allowed_extensions) ||
    parsed.allowed_extensions.length !== validIds.length ||
    parsed.allowed_origins !== undefined
  ) {
    throw new InstallerContractError('MANIFEST_ROUNDTRIP_FAILED', 'Rendered Firefox NMH manifest failed contract verification.');
  }

  return { jsonText, parsed };
}

/**
 * Inspects existing WXT build artifacts under browser-extension/.output/
 * to verify manifest_version, nativeMessaging permission, and Firefox Gecko ID.
 */
export function inspectWxtExtensionArtifacts(extensionRootDir) {
  const chromeManifestPath = path.join(extensionRootDir, '.output', 'chrome-mv3', 'manifest.json');
  const firefoxManifestPath = path.join(extensionRootDir, '.output', 'firefox-mv3', 'manifest.json');
  const issues = [];

  let chromeManifest = null;
  let firefoxManifest = null;

  if (!fs.existsSync(chromeManifestPath)) {
    issues.push(`Missing WXT Chromium artifact: ${chromeManifestPath}`);
  } else {
    chromeManifest = JSON.parse(fs.readFileSync(chromeManifestPath, 'utf8'));
    if (chromeManifest.manifest_version !== 3) {
      issues.push(`Chromium WXT manifest_version must be 3, got ${chromeManifest.manifest_version}`);
    }
    if (!Array.isArray(chromeManifest.permissions) || !chromeManifest.permissions.includes('nativeMessaging')) {
      issues.push('Chromium WXT manifest is missing nativeMessaging permission.');
    }
  }

  if (!fs.existsSync(firefoxManifestPath)) {
    issues.push(`Missing WXT Firefox artifact: ${firefoxManifestPath}`);
  } else {
    firefoxManifest = JSON.parse(fs.readFileSync(firefoxManifestPath, 'utf8'));
    if (firefoxManifest.manifest_version !== 3) {
      issues.push(`Firefox WXT manifest_version must be 3, got ${firefoxManifest.manifest_version}`);
    }
    if (!Array.isArray(firefoxManifest.permissions) || !firefoxManifest.permissions.includes('nativeMessaging')) {
      issues.push('Firefox WXT manifest is missing nativeMessaging permission.');
    }
  }

  const firefoxGeckoId = firefoxManifest?.browser_specific_settings?.gecko?.id ?? null;
  if (firefoxManifest !== null && !isValidFirefoxAddonId(firefoxGeckoId)) {
    issues.push(`Firefox WXT manifest has missing or invalid browser_specific_settings.gecko.id: "${String(firefoxGeckoId)}"`);
  }

  return {
    ok: issues.length === 0,
    issues,
    chromeManifestPath,
    firefoxManifestPath,
    chromeVersion: chromeManifest?.version ?? null,
    firefoxVersion: firefoxManifest?.version ?? null,
    firefoxGeckoId,
  };
}

/**
 * Plans a full per-user NMH installation (manifest files + HKCU registry keys).
 * Fails closed on any missing/invalid browser target or extension ID.
 */
export function planPerUserInstall({
  installDir,
  browsers,
  chromiumExtensionIds = undefined,
  firefoxExtensionIds = undefined,
  chromeTemplateText = undefined,
  firefoxTemplateText = undefined,
}) {
  const validInstallDir = validateAbsoluteWindowsDir(installDir, 'installDir');
  const requestedBrowsers = validateRequestedBrowsers(browsers);
  const nmhDir = joinWindowsPath(validInstallDir, NMH_SUBDIR);
  const nmhExePath = validateAbsoluteNmhExePath(joinWindowsPath(validInstallDir, NMH_EXE_NAME));

  const chromiumBrowsers = requestedBrowsers.filter((b) => BROWSER_REGISTRY_TARGETS[b].family === 'chromium');
  const firefoxBrowsers = requestedBrowsers.filter((b) => BROWSER_REGISTRY_TARGETS[b].family === 'firefox');

  const manifestFiles = [];
  const registryWrites = [];

  if (chromiumBrowsers.length > 0) {
    const chromiumManifest = buildChromiumManifest({
      nmhExePath,
      chromiumExtensionIds,
      templateText: chromeTemplateText,
    });
    const manifestPath = joinWindowsPath(nmhDir, NMH_CHROMIUM_FILENAME);
    manifestFiles.push({
      family: 'chromium',
      path: manifestPath,
      content: chromiumManifest.jsonText,
      parsed: chromiumManifest.parsed,
    });
    for (const browserId of chromiumBrowsers) {
      const target = BROWSER_REGISTRY_TARGETS[browserId];
      registryWrites.push({
        browser: browserId,
        family: 'chromium',
        hkcuKey: target.hkcuKey,
        hkcuParentKey: target.hkcuParentKey,
        manifestPath,
      });
    }
  }

  if (firefoxBrowsers.length > 0) {
    const firefoxManifest = buildFirefoxManifest({
      nmhExePath,
      firefoxExtensionIds,
      templateText: firefoxTemplateText,
    });
    const manifestPath = joinWindowsPath(nmhDir, NMH_FIREFOX_FILENAME);
    manifestFiles.push({
      family: 'firefox',
      path: manifestPath,
      content: firefoxManifest.jsonText,
      parsed: firefoxManifest.parsed,
    });
    for (const browserId of firefoxBrowsers) {
      const target = BROWSER_REGISTRY_TARGETS[browserId];
      registryWrites.push({
        browser: browserId,
        family: 'firefox',
        hkcuKey: target.hkcuKey,
        hkcuParentKey: target.hkcuParentKey,
        manifestPath,
      });
    }
  }

  return {
    hostName: NATIVE_HOST_NAME,
    scope: 'per-user-hkcu',
    installDir: validInstallDir,
    nmhDir,
    nmhExePath,
    browsers: requestedBrowsers,
    manifestFiles,
    registryWrites,
    ownershipRegKey: OWNERSHIP_REG_KEY,
  };
}

/**
 * Verifies whether an existing HKCU registration is safely owned by VelocityDM.
 */
export function verifyExistingRegistrationOwnership({
  browser,
  existingManifestPath,
  expectedManifestPath,
  recordedOwnedPath,
  readFileIfExists,
}) {
  if (!existingManifestPath || existingManifestPath.trim().length === 0) {
    return { owned: true, reason: 'absent' };
  }

  const normExisting = normalizeWindowsPathForCompare(existingManifestPath);
  const normExpected = normalizeWindowsPathForCompare(expectedManifestPath);
  const normRecorded = recordedOwnedPath ? normalizeWindowsPathForCompare(recordedOwnedPath) : '';

  if (normExisting === normExpected) {
    // Also verify existing file content if present on disk so a foreign manifest
    // manually placed at the same path cannot be silently clobbered without check.
    const existingText = readFileIfExists?.(existingManifestPath);
    if (typeof existingText === 'string') {
      try {
        const parsed = JSON.parse(existingText);
        if (
          parsed?.name !== NATIVE_HOST_NAME ||
          typeof parsed?.path !== 'string' ||
          !normalizeWindowsPathForCompare(parsed.path).endsWith(`\\${NMH_EXE_NAME}`)
        ) {
          return {
            owned: false,
            reason: 'foreign_manifest_content',
            browser,
            existingManifestPath,
          };
        }
      } catch {
        return {
          owned: false,
          reason: 'corrupt_or_foreign_manifest',
          browser,
          existingManifestPath,
        };
      }
    }
    return { owned: true, reason: 'matches_expected_path' };
  }

  if (normRecorded.length > 0 && normExisting === normRecorded) {
    const existingText = readFileIfExists?.(existingManifestPath);
    if (typeof existingText === 'string') {
      try {
        const parsed = JSON.parse(existingText);
        if (
          parsed?.name === NATIVE_HOST_NAME &&
          typeof parsed?.path === 'string' &&
          normalizeWindowsPathForCompare(parsed.path).endsWith(`\\${NMH_EXE_NAME}`)
        ) {
          return { owned: true, reason: 'matches_recorded_product_upgrade' };
        }
      } catch {
        return {
          owned: false,
          reason: 'recorded_path_not_valid_product_manifest',
          browser,
          existingManifestPath,
        };
      }
    } else {
      return { owned: true, reason: 'matches_recorded_product_upgrade_missing_old_file' };
    }
  }

  return {
    owned: false,
    reason: 'foreign_registration_path',
    browser,
    existingManifestPath,
  };
}

/**
 * Applies a per-user install plan atomically against injectable registry + fs
 * adapters. Checks ownership of ALL requested browsers BEFORE mutating any
 * files or HKCU keys.
 */
export function applyOwnedInstall(plan, adapters) {
  const { registry, fs: fsAdapter } = adapters;

  // Enforce HKCU-only invariant
  for (const write of plan.registryWrites) {
    if (!write.hkcuKey.startsWith('HKCU\\')) {
      throw new InstallerContractError('NON_HKCU_KEY', `Forbidden non-HKCU registry key: ${write.hkcuKey}`);
    }
  }

  // Atomic pre-flight ownership check across all requested browsers
  const conflicts = [];
  for (const write of plan.registryWrites) {
    const existing = registry.getDefaultValue(write.hkcuKey);
    const recorded = registry.getValue(plan.ownershipRegKey, write.browser);
    const check = verifyExistingRegistrationOwnership({
      browser: write.browser,
      existingManifestPath: existing,
      expectedManifestPath: write.manifestPath,
      recordedOwnedPath: recorded,
      readFileIfExists: (p) => fsAdapter.readFileIfExists(p),
    });
    if (!check.owned) {
      conflicts.push(check);
    }
  }

  if (conflicts.length > 0) {
    throw new InstallerContractError(
      'OWNERSHIP_CONFLICT',
      `Refusing to overwrite non-product HKCU registration(s): ${conflicts.map((c) => `${c.browser}=${c.existingManifestPath} (${c.reason})`).join('; ')}`,
      conflicts,
    );
  }

  // Write exact local manifest files
  fsAdapter.mkdir(plan.nmhDir);
  for (const file of plan.manifestFiles) {
    fsAdapter.writeFile(file.path, file.content);
  }

  // Write ownership-verified HKCU keys + ownership ledger
  for (const write of plan.registryWrites) {
    registry.setDefaultValue(write.hkcuKey, write.manifestPath);
    registry.setValue(plan.ownershipRegKey, write.browser, write.manifestPath);
  }
  registry.setValue(plan.ownershipRegKey, 'InstallDir', plan.installDir);
  registry.setValue(plan.ownershipRegKey, 'NmhExePath', plan.nmhExePath);

  return {
    installedManifests: plan.manifestFiles.map((f) => f.path),
    registeredKeys: plan.registryWrites.map((w) => ({
      browser: w.browser,
      hkcuKey: w.hkcuKey,
      manifestPath: w.manifestPath,
    })),
  };
}

/**
 * Applies a clean, ownership-verified uninstall against injectable registry + fs
 * adapters. Only removes HKCU org.velocitydm.nmh subkeys pointing to this
 * installation's exact manifest paths, preserves foreign entries & unrelated
 * sibling registrations, and removes only exact installer-owned files.
 */
export function applyOwnedUninstall({ installDir }, adapters) {
  const validInstallDir = validateAbsoluteWindowsDir(installDir, 'installDir');
  const nmhDir = joinWindowsPath(validInstallDir, NMH_SUBDIR);
  const { registry, fs: fsAdapter } = adapters;

  const removedKeys = [];
  const preservedForeignKeys = [];
  const removedFiles = [];

  for (const browserId of SUPPORTED_BROWSERS) {
    const target = BROWSER_REGISTRY_TARGETS[browserId];
    const expectedManifestPath = joinWindowsPath(nmhDir, target.manifestFileName);
    const existing = registry.getDefaultValue(target.hkcuKey);

    if (existing !== null && existing !== undefined && existing.length > 0) {
      if (normalizeWindowsPathForCompare(existing) === normalizeWindowsPathForCompare(expectedManifestPath)) {
        registry.deleteKey(target.hkcuKey);
        registry.deleteValue(OWNERSHIP_REG_KEY, browserId);
        removedKeys.push(target.hkcuKey);
      } else {
        preservedForeignKeys.push({
          browser: browserId,
          hkcuKey: target.hkcuKey,
          existingManifestPath: existing,
        });
      }
    } else {
      registry.deleteValue(OWNERSHIP_REG_KEY, browserId);
    }
  }

  const recordedInstallDir = registry.getValue(OWNERSHIP_REG_KEY, 'InstallDir');
  if (
    typeof recordedInstallDir === 'string' &&
    normalizeWindowsPathForCompare(recordedInstallDir) === normalizeWindowsPathForCompare(validInstallDir)
  ) {
    registry.deleteKey(OWNERSHIP_REG_KEY);
  }

  // Delete ONLY exact installer-owned manifest files
  for (const fileName of [NMH_CHROMIUM_FILENAME, NMH_FIREFOX_FILENAME, NMH_STATE_FILENAME]) {
    const candidate = joinWindowsPath(nmhDir, fileName);
    if (fsAdapter.deleteFileIfExists(candidate)) {
      removedFiles.push(candidate);
    }
  }

  fsAdapter.rmdirIfEmpty(nmhDir);
  fsAdapter.rmdirIfEmpty(validInstallDir);

  return {
    removedKeys,
    preservedForeignKeys,
    removedFiles,
  };
}

/**
 * Deterministic in-memory Windows HKCU Registry + Filesystem adapter for
 * contract regression testing without mutating host registry or disk.
 */
export function createInMemoryWindowsEnv() {
  const regKeys = new Map(); // normalizedKey -> { originalKey, values: Map<name, string> }
  const files = new Map(); // normalizedPath -> { originalPath, content: string }
  const dirs = new Set(); // normalizedDirPath

  const normKey = (k) => k.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

  const ensureKey = (key) => {
    const nk = normKey(key);
    if (!regKeys.has(nk)) {
      regKeys.set(nk, { originalKey: key, values: new Map() });
    }
    return regKeys.get(nk);
  };

  const registry = {
    setDefaultValue(key, value) {
      ensureKey(key).values.set('', String(value));
    },
    getDefaultValue(key) {
      return regKeys.get(normKey(key))?.values.get('') ?? null;
    },
    setValue(key, name, value) {
      ensureKey(key).values.set(name, String(value));
    },
    getValue(key, name) {
      return regKeys.get(normKey(key))?.values.get(name) ?? null;
    },
    hasKey(key) {
      return regKeys.has(normKey(key));
    },
    deleteValue(key, name) {
      const entry = regKeys.get(normKey(key));
      if (entry) {
        entry.values.delete(name);
      }
    },
    deleteKey(key) {
      regKeys.delete(normKey(key));
    },
    listKeys() {
      return Array.from(regKeys.values()).map((e) => e.originalKey);
    },
  };

  const fsAdapter = {
    mkdir(dirPath) {
      dirs.add(normalizeWindowsPathForCompare(dirPath));
    },
    writeFile(filePath, content) {
      const n = normalizeWindowsPathForCompare(filePath);
      const lastSep = n.lastIndexOf('\\');
      if (lastSep > 2) {
        dirs.add(n.slice(0, lastSep));
      }
      files.set(n, { originalPath: normalizeWindowsPath(filePath), content: String(content) });
    },
    readFileIfExists(filePath) {
      return files.get(normalizeWindowsPathForCompare(filePath))?.content ?? null;
    },
    exists(filePath) {
      return files.has(normalizeWindowsPathForCompare(filePath));
    },
    dirExists(dirPath) {
      return dirs.has(normalizeWindowsPathForCompare(dirPath));
    },
    deleteFileIfExists(filePath) {
      return files.delete(normalizeWindowsPathForCompare(filePath));
    },
    rmdirIfEmpty(dirPath) {
      const target = normalizeWindowsPathForCompare(dirPath);
      const prefix = `${target}\\`;
      for (const fileKey of files.keys()) {
        if (fileKey.startsWith(prefix)) {
          return false;
        }
      }
      for (const dirKey of dirs.keys()) {
        if (dirKey !== target && dirKey.startsWith(prefix)) {
          return false;
        }
      }
      return dirs.delete(target);
    },
    listFiles() {
      return Array.from(files.values()).map((f) => f.originalPath);
    },
  };

  return { registry, fs: fsAdapter };
}

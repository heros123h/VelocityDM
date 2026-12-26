import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const FORBIDDEN_KEYS = Object.freeze([
  'host_permissions',
  'optional_host_permissions',
  'optional_permissions',
  'background',
  'content_scripts',
  'externally_connectable',
  'devtools_page',
  'side_panel',
]);

const SCRIPT_TAG_RE = /<script\s+([^>]*)>/gi;
const MODULE_TYPE_ATTR_RE =
  /(?:^|\s)type\s*=\s*(?:"module"|'module'|module(?=$|[\s/]))/i;
const SRC_ATTR_RE =
  /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const RECOGNIZED_CHUNK_SRC_RE =
  /^(?:\/|\.\/)?chunks\/([A-Za-z0-9_][A-Za-z0-9._-]*\.js)$/;

/**
 * Checks whether a value is a non-null, non-array object.
 *
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates that a parsed manifest value matches the read-only passive MV3
 * browser extension preview contract without logging any manifest contents.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function verifyPassiveManifest(value) {
  if (!isRecord(value)) {
    return false;
  }

  if (!Object.hasOwn(value, 'manifest_version') || value.manifest_version !== 3) {
    return false;
  }

  if (!Object.hasOwn(value, 'permissions') || !Array.isArray(value.permissions)) {
    return false;
  }

  if (
    value.permissions.length !== 1 ||
    !Object.hasOwn(value.permissions, 0) ||
    value.permissions[0] !== 'storage'
  ) {
    return false;
  }

  if (!Object.hasOwn(value, 'action') || !isRecord(value.action)) {
    return false;
  }

  if (
    !Object.hasOwn(value.action, 'default_popup') ||
    value.action.default_popup !== 'popup.html'
  ) {
    return false;
  }

  for (const key of FORBIDDEN_KEYS) {
    if (Object.hasOwn(value, key) || key in value) {
      return false;
    }
  }

  return true;
}

/**
 * Verifies that sibling popup.html exists as a readable, nonempty regular file
 * and is not a direct symbolic link, without echoing any file contents.
 *
 * @param {string} manifestPath
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
function verifySiblingPopup(manifestPath) {
  const popupDir = path.dirname(manifestPath);
  const popupPath = path.join(popupDir, 'popup.html');

  let popupStats;
  try {
    popupStats = lstatSync(popupPath);
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return { ok: false, reason: 'missing popup.html' };
    }
    return { ok: false, reason: 'unreadable popup.html' };
  }

  if (popupStats.isSymbolicLink()) {
    return { ok: false, reason: 'popup.html is a symbolic link' };
  }

  if (!popupStats.isFile()) {
    return { ok: false, reason: 'popup.html is not a regular file' };
  }

  if (popupStats.size <= 0) {
    return { ok: false, reason: 'empty popup.html' };
  }

  let fd;
  try {
    fd = openSync(popupPath, 'r');
    if (readSync(fd, new Uint8Array(1), 0, 1, 0) <= 0) {
      return { ok: false, reason: 'empty popup.html' };
    }
  } catch {
    return { ok: false, reason: 'unreadable popup.html' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read probe.
      }
    }
  }

  let popupHtml;
  try {
    popupHtml = readFileSync(popupPath, 'utf8');
  } catch {
    return { ok: false, reason: 'unreadable popup.html' };
  }

  for (const scriptMatch of popupHtml.matchAll(SCRIPT_TAG_RE)) {
    const attrs = scriptMatch[1] ?? '';
    if (!MODULE_TYPE_ATTR_RE.test(attrs)) {
      continue;
    }

    const srcMatch = SRC_ATTR_RE.exec(attrs);
    if (!srcMatch) {
      continue;
    }

    const srcValue = srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '';
    const chunkMatch = RECOGNIZED_CHUNK_SRC_RE.exec(srcValue);
    if (!chunkMatch) {
      continue;
    }

    const chunkPath = path.join(popupDir, 'chunks', chunkMatch[1]);

    let chunkStats;
    try {
      chunkStats = lstatSync(chunkPath);
    } catch {
      return { ok: false, reason: 'missing or unusable local popup module' };
    }

    if (
      chunkStats.isSymbolicLink() ||
      !chunkStats.isFile() ||
      chunkStats.size <= 0
    ) {
      return { ok: false, reason: 'missing or unusable local popup module' };
    }

    let chunkFd;
    try {
      chunkFd = openSync(chunkPath, 'r');
      if (readSync(chunkFd, new Uint8Array(1), 0, 1, 0) <= 0) {
        return { ok: false, reason: 'missing or unusable local popup module' };
      }
    } catch {
      return { ok: false, reason: 'missing or unusable local popup module' };
    } finally {
      if (chunkFd !== undefined) {
        try {
          closeSync(chunkFd);
        } catch {
          // Ignore close errors after read probe.
        }
      }
    }
  }

  return { ok: true };
}

/**
 * Reads, parses, and validates a single explicit manifest file path and its
 * sibling popup.html without echoing any file contents.
 *
 * @param {string} filePath
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
function verifyManifestFile(filePath) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return { ok: false, reason: 'unreadable file' };
  }

  let raw;
  try {
    const stats = statSync(filePath);
    if (!stats.isFile()) {
      return { ok: false, reason: 'not a regular file' };
    }
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return { ok: false, reason: 'unreadable file' };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid JSON' };
  }

  if (!verifyPassiveManifest(parsed)) {
    return { ok: false, reason: 'out-of-scope manifest' };
  }

  return verifySiblingPopup(filePath);
}

/**
 * Executes the CLI for one or more explicit manifest file paths.
 *
 * @param {string[]} args
 * @returns {number}
 */
function runCli(args) {
  if (!Array.isArray(args) || args.length === 0) {
    process.stderr.write(
      'Usage: node installer/verify-passive-extension.mjs <manifest.json> [...manifest.json]\n',
    );
    return 1;
  }

  let exitCode = 0;

  for (const filePath of args) {
    const result = verifyManifestFile(filePath);
    if (result.ok) {
      process.stdout.write(`OK: ${filePath}\n`);
    } else {
      process.stderr.write(`FAIL: ${filePath} (${result.reason})\n`);
      exitCode = 1;
    }
  }

  return exitCode;
}

function isDirectExecution() {
  const entryArg = process.argv[1];
  if (typeof entryArg !== 'string' || entryArg.length === 0) {
    return false;
  }

  const modulePath = fileURLToPath(import.meta.url);
  const resolvedEntry = path.resolve(entryArg);

  try {
    const realModule = realpathSync(modulePath);
    const realEntry = realpathSync(resolvedEntry);
    if (process.platform === 'win32') {
      return realModule.toLowerCase() === realEntry.toLowerCase();
    }
    return realModule === realEntry;
  } catch {
    if (process.platform === 'win32') {
      return modulePath.toLowerCase() === resolvedEntry.toLowerCase();
    }
    return modulePath === resolvedEntry;
  }
}

if (isDirectExecution()) {
  process.exitCode = runCli(process.argv.slice(2));
}

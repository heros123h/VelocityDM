/**
 * VelocityDM v1.0 Integrated Product Runtime Acceptance — Shared Core Utilities.
 *
 * Pure zero-dependency Node ESM module providing:
 * - Strict exit code & fail-closed verdict contracts (PASS=0, FAIL=1, BLOCKED=2).
 * - Actual binary SHA-256 pinning & PE audit verification (never fakes artifacts).
 * - Isolated profile & pre-existing DB/registry guards (never touches user data).
 * - Parameterizable English + Vietnamese Fluent UI Automation selector profiles.
 * - Read-only SQLite evidence collection (never creates or mutates DB files).
 * - Streaming SHA-256 file verification for large (512 MB+) outputs.
 * - External media authorization & DRM/protected-music fail-closed enforcement.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectWxtExtensionArtifacts } from '../../installer/nmh-manifest.mjs';
import { auditPeFile } from '../../installer/pe-metadata-audit.mjs';

export const EXIT_PASS = 0;
export const EXIT_FAIL = 1;
export const EXIT_BLOCKED = 2;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

const PERSONAL_BROWSER_PROFILE_PATTERNS = [
  /\\google\\chrome\\user data(?:\\|$)/i,
  /\\microsoft\\edge\\user data(?:\\|$)/i,
  /\\bravesoftware\\brave-browser\\user data(?:\\|$)/i,
  /\\coccoc\\browser\\user data(?:\\|$)/i,
  /\\mozilla\\firefox\\profiles(?:\\|$)/i,
  /\\opera software\\opera(?:\\|$)/i,
  /\\vivaldi\\user data(?:\\|$)/i,
];

const DRM_OR_PROTECTED_MUSIC_HOST_PATTERNS = [
  /(?:^|\.)spotify\.com$/i,
  /(?:^|\.)scdn\.co$/i,
  /(?:^|\.)music\.apple\.com$/i,
  /(?:^|\.)tidal\.com$/i,
  /(?:^|\.)deezer\.com$/i,
  /(?:^|\.)qobuz\.com$/i,
  /(?:^|\.)music\.amazon\.[a-z.]+$/i,
  /(?:^|\.)netflix\.com$/i,
  /(?:^|\.)disneyplus\.com$/i,
  /(?:^|\.)primevideo\.com$/i,
  /(?:^|\.)hulu\.com$/i,
  /(?:^|\.)max\.com$/i,
  /(?:^|\.)hbomax\.com$/i,
  /(?:^|\.)widevine\.com$/i,
  /(?:^|\.)playready\.[a-z.]+$/i,
];

const DRM_OR_PROTECTED_PATH_RE =
  /(?:^|\/)(?:widevine|playready|fairplay|drm|eme|license|licensetoken|getlicense|clearkey)(?:\/|$|\.)|\.(?:lic|key|drm|wvm|ismv)$/i;

/**
 * Default parameterizable UI Automation selectors covering the shipping
 * Fluent VelocityDM main window in both English and Vietnamese locales.
 */
export const DEFAULT_SELECTORS = Object.freeze({
  windowTitlePatterns: Object.freeze(['VelocityDM']),
  addButton: Object.freeze([
    'Add download',
    'Add',
    'New download',
    'Thêm tải xuống',
    'Thêm',
    'Tải mới',
  ]),
  urlInput: Object.freeze([
    'Download address (URL)',
    'Địa chỉ tải xuống (URL)',
  ]),
  checkLinkButton: Object.freeze([
    'Check link',
    'Kiểm tra liên kết',
    'Kiểm tra link',
  ]),
  whenAddedSelect: Object.freeze([
    'When added',
    'Khi thêm',
  ]),
  whenAddedStartOption: Object.freeze([
    'Start now',
    'Tải ngay',
  ]),
  connectionsSelect: Object.freeze([
    'Connections',
    'Số kết nối',
  ]),
  connectionsOption8: Object.freeze([
    '8',
  ]),
  modalSubmitButton: Object.freeze([
    'Add to download list',
    'Thêm vào danh sách tải',
  ]),
  downloadNowButton: Object.freeze([
    'Add to download list',
    'Thêm vào danh sách tải',
    'Download now',
    'Start download',
    'Bắt đầu tải',
  ]),
  excludedModalSubmitLabels: Object.freeze([
    'Add',
    'Add download',
    'New download',
    'Thêm',
    'Thêm tải xuống',
    'Tải mới',
  ]),
  saveToMetadataLabel: Object.freeze([
    'Save to',
    'Lưu vào',
  ]),
  pauseButton: Object.freeze(['Pause', 'Tạm dừng']),
  resumeButton: Object.freeze(['Resume', 'Tiếp tục', 'Tải tiếp']),
  addDialogTitleOrMarker: Object.freeze([
    'Download address (URL)',
    'Địa chỉ tải xuống (URL)',
    'Add to download list',
    'Thêm vào danh sách tải',
    'Check link',
    'Kiểm tra liên kết',
    'When added',
    'Khi thêm',
    'Download now',
  ]),
  quality1080pMp4: Object.freeze([
    '1080p MP4',
    '1080p60 MP4',
    '1080p',
    '1920x1080',
    'MP4 1080p',
    'Full HD 1080p',
  ]),
  qualityMp3: Object.freeze([
    'MP3',
    'MP3 320kbps',
    'MP3 Audio',
    'Audio Only (MP3)',
    'Audio Only',
    'Âm thanh MP3',
    'Chỉ âm thanh',
  ]),
  segmentIndicator: Object.freeze([
    'Segment',
    'Segments',
    'Connections',
    'Phân đoạn',
    'Kết nối',
    'Chunk',
  ]),
  progressIndicator: Object.freeze([
    '%',
    'Downloading',
    'Paused',
    'Completed',
    'Đang tải',
    'Tạm dừng',
    'Hoàn tất',
    'Hoàn thành',
  ]),
  saveDirInput: Object.freeze([
    'Save to',
    'Save folder',
    'Download folder',
    'Save directory',
    'Lưu vào',
    'Thư mục lưu',
  ]),
  fileNameField: Object.freeze([
    'File name',
    'Filename',
    'Name',
    'Tên tệp',
    'Tên file',
  ]),
  fileSizeField: Object.freeze([
    'Size',
    'File size',
    'Total size',
    'Dung lượng',
    'Kích thước',
  ]),
});

/**
 * Loads and validates an optional JSON selector override file, merging
 * overrides onto DEFAULT_SELECTORS while preserving un-overridden keys.
 */
export function loadSelectors(selectorsFilePath = undefined) {
  const merged = {};
  for (const [key, val] of Object.entries(DEFAULT_SELECTORS)) {
    merged[key] = [...val];
  }

  if (typeof selectorsFilePath !== 'string' || selectorsFilePath.trim().length === 0) {
    return merged;
  }

  const resolved = path.resolve(selectorsFilePath.trim());
  if (!fs.existsSync(resolved)) {
    throw new Error(`Selector override file not found: ${resolved}`);
  }

  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Selector override file must contain a JSON object: ${resolved}`);
  }

  for (const [key, val] of Object.entries(raw)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SELECTORS, key)) {
      throw new Error(`Unknown selector key "${key}" in ${resolved}`);
    }
    if (!Array.isArray(val) || val.length === 0 || !val.every((s) => typeof s === 'string' && s.trim().length > 0)) {
      throw new Error(`Selector key "${key}" must be a non-empty array of non-empty strings.`);
    }
    merged[key] = val.map((s) => s.trim());
  }

  return merged;
}

export function isValidSha256Hex(value) {
  return typeof value === 'string' && SHA256_HEX_RE.test(value.trim());
}

/**
 * Parses either standard SHA256SUMS.txt (`<64-hex> *<filename>` or `<64-hex>  <filename>`)
 * or a JSON map (`{ "VelocityDM.exe": "<64-hex>" }` or `{ artifacts: [...] }`).
 */
export function parseArtifactHashesContent(content) {
  const map = new Map();
  if (typeof content !== 'string' || content.trim().length === 0) {
    return map;
  }

  const trimmed = content.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item.artifactName === 'string' && isValidSha256Hex(item.sha256)) {
          map.set(path.basename(item.artifactName).toLowerCase(), item.sha256.trim().toLowerCase());
        }
      }
      return map;
    }
    if (parsed && Array.isArray(parsed.artifacts)) {
      for (const item of parsed.artifacts) {
        if (item && typeof item.artifactName === 'string' && isValidSha256Hex(item.sha256)) {
          map.set(path.basename(item.artifactName).toLowerCase(), item.sha256.trim().toLowerCase());
        }
      }
      return map;
    }
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && isValidSha256Hex(v)) {
          map.set(path.basename(k).toLowerCase(), v.trim().toLowerCase());
        }
      }
      return map;
    }
  }

  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const cleaned = line.trim();
    if (!cleaned || cleaned.startsWith('#')) {
      continue;
    }
    const m = /^([0-9a-f]{64})\s+[* ]?(.+)$/i.exec(cleaned);
    if (m) {
      const hash = m[1].toLowerCase();
      const name = path.basename(m[2].trim()).toLowerCase();
      map.set(name, hash);
    }
  }

  return map;
}

export function resolveExpectedSha256({ filePath, explicitSha256, hashFilePath }) {
  if (typeof explicitSha256 === 'string' && explicitSha256.trim().length > 0) {
    return explicitSha256.trim().toLowerCase();
  }
  if (
    typeof hashFilePath === 'string' &&
    hashFilePath.trim().length > 0 &&
    fs.existsSync(hashFilePath.trim()) &&
    typeof filePath === 'string' &&
    filePath.trim().length > 0
  ) {
    const raw = fs.readFileSync(hashFilePath.trim(), 'utf8');
    const hashMap = parseArtifactHashesContent(raw);
    const key = path.basename(filePath.trim()).toLowerCase();
    return hashMap.get(key) ?? null;
  }
  return null;
}

export function computeFileSha256Sync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead = 0;
    let totalBytes = 0;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }
    return {
      sha256: hash.digest('hex'),
      sizeBytes: totalBytes,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function computeFileSha256Streaming(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let sizeBytes = 0;
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on('data', (chunk) => {
      sizeBytes += chunk.length;
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => {
      resolve({
        sha256: hash.digest('hex'),
        sizeBytes,
      });
    });
  });
}

/**
 * Verifies an actual product binary against existence, pinned SHA-256 hash,
 * and optional PE metadata/packer hygiene audit.
 *
 * Fail-closed contract:
 * - Missing binary or missing hash pin -> status: 'BLOCKED'
 * - Invalid hash pin format, hash mismatch, or PE audit failure -> status: 'FAIL'
 * - Exact match + clean PE -> status: 'OK'
 */
export function verifyPinnedProductBinary({
  role,
  filePath,
  expectedSha256,
  hashFilePath = undefined,
  requireHashPin = true,
  auditPe = true,
  peOptions = {},
}) {
  const missingPrerequisites = [];
  const failures = [];

  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    missingPrerequisites.push(`Missing actual product binary path for role "${role}".`);
    return {
      status: 'BLOCKED',
      role,
      filePath: null,
      expectedSha256: null,
      actualSha256: null,
      sizeBytes: null,
      peAudit: null,
      missingPrerequisites,
      failures,
    };
  }

  const resolvedPath = path.resolve(filePath.trim());
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    missingPrerequisites.push(`Actual product binary for role "${role}" does not exist: ${resolvedPath}`);
    return {
      status: 'BLOCKED',
      role,
      filePath: resolvedPath,
      expectedSha256: null,
      actualSha256: null,
      sizeBytes: null,
      peAudit: null,
      missingPrerequisites,
      failures,
    };
  }

  const resolvedExpected = resolveExpectedSha256({
    filePath: resolvedPath,
    explicitSha256: expectedSha256,
    hashFilePath,
  });

  if (requireHashPin && !resolvedExpected) {
    missingPrerequisites.push(
      `Missing pinned SHA-256 hash for "${path.basename(resolvedPath)}" (${role}); pass explicit SHA-256 or --artifact-hashes-file.`,
    );
    return {
      status: 'BLOCKED',
      role,
      filePath: resolvedPath,
      expectedSha256: null,
      actualSha256: null,
      sizeBytes: fs.statSync(resolvedPath).size,
      peAudit: null,
      missingPrerequisites,
      failures,
    };
  }

  if (resolvedExpected && !isValidSha256Hex(resolvedExpected)) {
    failures.push(`Malformed expected SHA-256 hash pin for "${path.basename(resolvedPath)}": "${resolvedExpected}".`);
  }

  const { sha256: actualSha256, sizeBytes } = computeFileSha256Sync(resolvedPath);

  if (resolvedExpected && isValidSha256Hex(resolvedExpected)) {
    if (actualSha256.toLowerCase() !== resolvedExpected.toLowerCase()) {
      failures.push(
        `SHA-256 pin mismatch for "${path.basename(resolvedPath)}" (${role}): expected ${resolvedExpected.toLowerCase()}, got ${actualSha256.toLowerCase()}.`,
      );
    }
  }

  let peAudit = null;
  if (auditPe) {
    peAudit = auditPeFile(resolvedPath, {
      role,
      requireVersionInfo: false,
      requireAsInvoker: true,
      ...peOptions,
    });
    if (!peAudit.passed) {
      for (const f of peAudit.failures) {
        failures.push(`[${path.basename(resolvedPath)}] ${f}`);
      }
    }
  }

  return {
    status: failures.length > 0 ? 'FAIL' : 'OK',
    role,
    filePath: resolvedPath,
    expectedSha256: resolvedExpected ? resolvedExpected.toLowerCase() : null,
    actualSha256,
    sizeBytes,
    peAudit,
    missingPrerequisites,
    failures,
  };
}

/**
 * Verifies actual built WXT MV3 Chromium extension artifacts exist and match
 * VelocityDM's manifest contract (never stubs an extension).
 */
export function verifyBuiltWxtChromiumExtension(extensionDir = undefined, repoRoot = DEFAULT_REPO_ROOT) {
  const extRoot = extensionDir
    ? path.resolve(extensionDir)
    : path.join(repoRoot, 'browser-extension');

  // Allow passing either browser-extension/ root or browser-extension/.output/chrome-mv3 directly.
  let chromeOutputDir;
  let wxtRootForAudit;
  if (
    fs.existsSync(path.join(extRoot, 'manifest.json')) &&
    fs.existsSync(path.join(extRoot, 'background.js'))
  ) {
    chromeOutputDir = extRoot;
    wxtRootForAudit = path.resolve(extRoot, '..', '..');
  } else {
    chromeOutputDir = path.join(extRoot, '.output', 'chrome-mv3');
    wxtRootForAudit = extRoot;
  }

  const missingPrerequisites = [];
  const failures = [];
  const requiredFiles = ['manifest.json', 'background.js', 'popup.html', 'content-scripts/video-overlay.js'];
  const fileHashes = {};

  for (const rel of requiredFiles) {
    const full = path.join(chromeOutputDir, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      missingPrerequisites.push(`Missing built WXT MV3 extension file: ${full}`);
    } else {
      fileHashes[rel] = computeFileSha256Sync(full).sha256;
    }
  }

  if (missingPrerequisites.length > 0) {
    return {
      status: 'BLOCKED',
      chromeOutputDir,
      fileHashes,
      manifest: null,
      missingPrerequisites,
      failures,
    };
  }

  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(chromeOutputDir, 'manifest.json'), 'utf8'));
    if (manifest.manifest_version !== 3) {
      failures.push(`WXT extension manifest_version must be 3, got ${manifest.manifest_version}.`);
    }
    if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes('nativeMessaging')) {
      failures.push('WXT extension manifest missing nativeMessaging permission.');
    }
  } catch (err) {
    failures.push(`Failed to parse WXT manifest.json: ${err.message}`);
  }

  const wxtAudit = fs.existsSync(path.join(wxtRootForAudit, '.output', 'firefox-mv3', 'manifest.json'))
    ? inspectWxtExtensionArtifacts(wxtRootForAudit)
    : null;
  if (wxtAudit && !wxtAudit.ok) {
    for (const issue of wxtAudit.issues) {
      failures.push(`WXT artifact audit: ${issue}`);
    }
  }

  return {
    status: failures.length > 0 ? 'FAIL' : 'OK',
    chromeOutputDir,
    fileHashes,
    manifest,
    missingPrerequisites,
    failures,
  };
}

/**
 * Verifies a URL is strictly HTTP/HTTPS on loopback (127.0.0.1, [::1], or localhost).
 */
export function assertLoopbackUrl(rawUrl, label = 'origin URL') {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0 || CONTROL_CHAR_RE.test(rawUrl)) {
    throw new Error(`Invalid ${label}: empty or contains control characters.`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Malformed ${label}: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http or https, got "${parsed.protocol}".`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== '::1' && host !== '[::1]' && host !== 'localhost') {
    throw new Error(`${label} must be loopback (127.0.0.1 / ::1 / localhost), got "${parsed.hostname}".`);
  }
  return parsed;
}

/**
 * Refuses any profile directory that points inside a personal browser profile tree.
 */
export function assertIsolatedProfileDir(dirPath, label = 'browser profile directory') {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) {
    throw new Error(`${label} must be a non-empty path.`);
  }
  const resolved = path.resolve(dirPath.trim());
  const winNormalized = resolved.replace(/\//g, '\\');
  for (const pattern of PERSONAL_BROWSER_PROFILE_PATTERNS) {
    if (pattern.test(winNormalized)) {
      throw new Error(
        `Refusing to use personal browser profile path for ${label}: "${resolved}". Supply a unique temporary isolated profile directory.`,
      );
    }
  }
  return resolved;
}

export function getDefaultAppDbPath(localAppData = process.env.LOCALAPPDATA) {
  if (typeof localAppData !== 'string' || localAppData.trim().length === 0) {
    return null;
  }
  return path.join(path.resolve(localAppData.trim()), 'org.velocitydm.app', 'velocitydm.sqlite3');
}

/**
 * Checks that the target VelocityDM SQLite database (and WAL/SHM companions)
 * is completely ABSENT before starting an acceptance run.
 * NEVER reads, modifies, moves, or deletes a pre-existing database!
 */
export function checkAppDbAbsentBeforeStart(dbPath) {
  if (typeof dbPath !== 'string' || dbPath.trim().length === 0) {
    return {
      isolated: false,
      status: 'BLOCKED',
      dbPath: null,
      existingFiles: [],
      reason: 'Unable to resolve VelocityDM SQLite DB path (LOCALAPPDATA unavailable and --app-db-path not set).',
    };
  }
  const resolved = path.resolve(dbPath.trim());
  const candidates = [resolved, `${resolved}-wal`, `${resolved}-shm`, `${resolved}-journal`];
  const existingFiles = candidates.filter((p) => fs.existsSync(p));
  if (existingFiles.length > 0) {
    return {
      isolated: false,
      status: 'BLOCKED',
      dbPath: resolved,
      existingFiles,
      reason:
        `Pre-existing VelocityDM app database detected (${existingFiles.join(', ')}). ` +
        'Refusing to read, modify, or overwrite existing user data. Run in a dedicated isolated test context with no pre-existing velocitydm.sqlite3.',
    };
  }
  return {
    isolated: true,
    status: 'OK',
    dbPath: resolved,
    existingFiles: [],
    reason: null,
  };
}

/**
 * Normalizes raw SQLite download & segment rows across snake_case / camelCase
 * column conventions used by Core A's SQLite persistence schema.
 */
export function normalizeSqliteEvidenceTables(rawDump) {
  const tables = rawDump?.tables ?? {};
  const downloads = [];
  const segments = [];

  const pick = (row, names) => {
    for (const name of names) {
      if (Object.prototype.hasOwnProperty.call(row, name) && row[name] !== undefined) {
        return row[name];
      }
    }
    return undefined;
  };

  for (const [tableName, rows] of Object.entries(tables)) {
    if (!Array.isArray(rows)) {
      continue;
    }
    const lower = tableName.toLowerCase();
    if (lower.includes('segment') || lower.includes('chunk') || lower.includes('range')) {
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        segments.push({
          tableName,
          downloadId: pick(row, ['download_id', 'downloadId', 'task_id', 'taskId', 'item_id']) ?? null,
          segmentIndex: Number(pick(row, ['segment_index', 'segmentIndex', 'idx', 'index', 'id']) ?? -1),
          startByte: Number(pick(row, ['start_byte', 'startByte', 'range_start', 'start']) ?? -1),
          currentByte: Number(pick(row, ['current_byte', 'currentByte', 'downloaded_byte', 'offset', 'cursor', 'current']) ?? -1),
          endByte: Number(pick(row, ['end_byte', 'endByte', 'range_end', 'end']) ?? -1),
          state: String(pick(row, ['state', 'status']) ?? ''),
          raw: row,
        });
      }
    } else if (lower.includes('download') || lower.includes('task') || lower.includes('item')) {
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const urlVal = pick(row, ['url', 'final_url', 'finalUrl', 'source_url']);
        if (urlVal === undefined && pick(row, ['file_name', 'fileName', 'filename']) === undefined) {
          continue;
        }
        downloads.push({
          tableName,
          id: pick(row, ['id', 'download_id', 'downloadId']) ?? null,
          url: urlVal !== undefined ? String(urlVal) : null,
          fileName: pick(row, ['file_name', 'fileName', 'filename', 'name']) ?? null,
    engineKind: pick(row, ['engine_kind', 'engineKind']) ?? null,
          saveDir: pick(row, ['save_dir', 'saveDir', 'save_path', 'output_dir', 'directory']) ?? null,
          outputPath: pick(row, ['output_path', 'outputPath', 'file_path', 'filePath']) ?? null,
          status: String(pick(row, ['status', 'state']) ?? ''),
          totalBytes:
            pick(row, ['total_bytes', 'totalBytes', 'size', 'file_size']) !== null &&
            pick(row, ['total_bytes', 'totalBytes', 'size', 'file_size']) !== undefined
              ? Number(pick(row, ['total_bytes', 'totalBytes', 'size', 'file_size']))
              : null,
          downloadedBytes:
            pick(row, ['downloaded_bytes', 'downloadedBytes', 'received_bytes', 'bytes_downloaded']) !== null &&
            pick(row, ['downloaded_bytes', 'downloadedBytes', 'received_bytes', 'bytes_downloaded']) !== undefined
              ? Number(pick(row, ['downloaded_bytes', 'downloadedBytes', 'received_bytes', 'bytes_downloaded']))
              : null,
          resumable: Boolean(pick(row, ['resumable', 'is_resumable', 'accept_ranges']) ?? false),
          computedChecksum: pick(row, ['computed_checksum', 'computedChecksum', 'sha256']) ?? null,
          raw: row,
        });
      }
    }
  }

  return {
    tableNames: Object.keys(tables),
    downloads,
    segments,
  };
}

const PYTHON_READONLY_SQLITE_SCRIPT = [
  'import json, pathlib, sqlite3, sys',
  'db_path = pathlib.Path(sys.argv[1]).resolve()',
  'if not db_path.is_file():',
  '    print(json.dumps({"ok": False, "error": "Database file does not exist"}))',
  '    sys.exit(2)',
  'uri = db_path.as_uri() + "?mode=ro"',
  'conn = sqlite3.connect(uri, uri=True, timeout=5.0)',
  'conn.row_factory = sqlite3.Row',
  'try:',
  '    cur = conn.cursor()',
  '    tables = {}',
  '    names = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type=\'table\' AND name NOT LIKE \'sqlite_%\'").fetchall()]',
  '    for name in names:',
  '        safe = name.replace(\'"\', \'""\')',
  '        rows = cur.execute(f\'SELECT * FROM "{safe}" LIMIT 5000\').fetchall()',
  '        tables[name] = [dict(r) for r in rows]',
  '    print(json.dumps({"ok": True, "tables": tables}, default=str))',
  'finally:',
  '    conn.close()',
].join('\n');

/**
 * Reads SQLite evidence strictly in read-only mode (NEVER creates or mutates DB).
 * Tries built-in Node `node:sqlite` (readOnly: true) first, then Python `sqlite3`
 * with URI `?mode=ro`. Accepts an injectable `customReader` for deterministic tests.
 */
export async function readSqliteEvidenceReadOnly(dbPath, options = {}) {
  const { pythonExe = 'python', customReader = undefined } = options;

  if (typeof dbPath !== 'string' || dbPath.trim().length === 0) {
    return {
      ok: false,
      reader: 'none',
      dbPath: null,
      error: 'Database path is required.',
      evidence: null,
    };
  }

  const resolved = path.resolve(dbPath.trim());
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return {
      ok: false,
      reader: 'none',
      dbPath: resolved,
      error: `Database file does not exist (refusing to create): ${resolved}`,
      evidence: null,
    };
  }

  if (typeof customReader === 'function') {
    const rawDump = await customReader(resolved);
    return {
      ok: true,
      reader: 'custom',
      dbPath: resolved,
      error: null,
      evidence: normalizeSqliteEvidenceTables(rawDump),
    };
  }

  // 1. Try built-in Node 22.5+ node:sqlite in strict readOnly mode
  try {
    const nodeSqlite = await import('node:sqlite');
    if (typeof nodeSqlite.DatabaseSync === 'function') {
      const db = new nodeSqlite.DatabaseSync(resolved, { readOnly: true });
      try {
        const tableRows = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
          .all();
        const tables = {};
        for (const t of tableRows) {
          const safeName = String(t.name).replace(/"/g, '""');
          tables[t.name] = db.prepare(`SELECT * FROM "${safeName}" LIMIT 5000`).all();
        }
        return {
          ok: true,
          reader: 'node:sqlite-readonly',
          dbPath: resolved,
          error: null,
          evidence: normalizeSqliteEvidenceTables({ tables }),
        };
      } finally {
        db.close();
      }
    }
  } catch {
    // Fall through to Python sqlite3 ?mode=ro
  }

  // 2. Try Python built-in sqlite3 in strict ?mode=ro URI mode
  const candidates = pythonExe === 'python' ? ['python', 'py'] : [pythonExe];
  const errors = [];
  for (const bin of candidates) {
    try {
      const args = bin === 'py'
        ? ['-3', '-c', PYTHON_READONLY_SQLITE_SCRIPT, resolved]
        : ['-c', PYTHON_READONLY_SQLITE_SCRIPT, resolved];
      const stdout = execFileSync(bin, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
      });
      const parsed = JSON.parse(stdout.trim());
      if (parsed.ok !== true) {
        return {
          ok: false,
          reader: `${bin}-sqlite3-readonly`,
          dbPath: resolved,
          error: parsed.error || 'Read-only SQLite query failed.',
          evidence: null,
        };
      }
      return {
        ok: true,
        reader: `${bin}-sqlite3-readonly`,
        dbPath: resolved,
        error: null,
        evidence: normalizeSqliteEvidenceTables(parsed),
      };
    } catch (err) {
      errors.push(`${bin}: ${err.message}`);
    }
  }

  return {
    ok: false,
    reader: 'unavailable',
    dbPath: resolved,
    error: `No read-only SQLite reader available (${errors.join('; ')}).`,
    evidence: null,
  };
}

/**
 * Checks whether a URL targets DRM, EME, or protected music streaming services.
 */
export function isDrmOrProtectedMusicUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (DRM_OR_PROTECTED_MUSIC_HOST_PATTERNS.some((re) => re.test(host))) {
      return true;
    }
    if (DRM_OR_PROTECTED_PATH_RE.test(parsed.pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Validates optional external media URL + explicit user authorization attestation.
 * - Rejects DRM / protected music with FAIL.
 * - Blocks if external extractor is required but URL or authorization attestation is missing.
 */
export function validateExternalMediaAuthorization({
  url = undefined,
  authorizationFilePath = undefined,
  requireExternalExtractor = false,
} = {}) {
  const hasUrl = typeof url === 'string' && url.trim().length > 0;
  if (!hasUrl) {
    if (requireExternalExtractor) {
      return {
        status: 'BLOCKED',
        enabled: false,
        url: null,
        attestation: null,
        missingPrerequisites: [
          'External extractor verification requested without --authorized-external-url and --external-media-authorization-file.',
        ],
        failures: [],
      };
    }
    return {
      status: 'SKIPPED',
      enabled: false,
      url: null,
      attestation: null,
      missingPrerequisites: [],
      failures: [],
    };
  }

  const trimmedUrl = url.trim();
  let parsed;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    return {
      status: 'FAIL',
      enabled: true,
      url: trimmedUrl,
      attestation: null,
      missingPrerequisites: [],
      failures: [`Invalid external media URL: "${trimmedUrl}".`],
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      status: 'FAIL',
      enabled: true,
      url: trimmedUrl,
      attestation: null,
      missingPrerequisites: [],
      failures: [`External media URL must be http or https, got "${parsed.protocol}".`],
    };
  }

  if (isDrmOrProtectedMusicUrl(trimmedUrl)) {
    return {
      status: 'FAIL',
      enabled: true,
      url: trimmedUrl,
      attestation: null,
      missingPrerequisites: [],
      failures: [
        `Refused DRM or protected-music URL for QA-03 external extractor: "${trimmedUrl}". Only non-DRM user-controlled authorized media is allowed.`,
      ],
    };
  }

  if (
    typeof authorizationFilePath !== 'string' ||
    authorizationFilePath.trim().length === 0 ||
    !fs.existsSync(path.resolve(authorizationFilePath.trim()))
  ) {
    return {
      status: 'BLOCKED',
      enabled: true,
      url: trimmedUrl,
      attestation: null,
      missingPrerequisites: [
        'External media URL provided without a valid --external-media-authorization-file attestation proving user-controlled non-DRM authorization.',
      ],
      failures: [],
    };
  }

  let attestation;
  try {
    attestation = JSON.parse(fs.readFileSync(path.resolve(authorizationFilePath.trim()), 'utf8'));
  } catch (err) {
    return {
      status: 'FAIL',
      enabled: true,
      url: trimmedUrl,
      attestation: null,
      missingPrerequisites: [],
      failures: [`Failed to parse external media authorization file: ${err.message}`],
    };
  }

  const failures = [];
  if (!attestation || typeof attestation !== 'object' || Array.isArray(attestation)) {
    failures.push('External media authorization attestation must be a JSON object.');
  } else {
    if (typeof attestation.authorizedBy !== 'string' || attestation.authorizedBy.trim().length === 0) {
      failures.push('Authorization attestation missing non-empty "authorizedBy".');
    }
    if (typeof attestation.mediaOwner !== 'string' || attestation.mediaOwner.trim().length === 0) {
      failures.push('Authorization attestation missing non-empty "mediaOwner".');
    }
    if (attestation.url !== trimmedUrl) {
      failures.push(`Authorization attestation URL "${attestation.url ?? ''}" does not match supplied URL "${trimmedUrl}".`);
    }
    if (attestation.nonDrmConfirmed !== true) {
      failures.push('Authorization attestation must explicitly confirm "nonDrmConfirmed": true.');
    }
    if (attestation.nonProtectedMusicConfirmed !== true) {
      failures.push('Authorization attestation must explicitly confirm "nonProtectedMusicConfirmed": true.');
    }
  }

  return {
    status: failures.length > 0 ? 'FAIL' : 'OK',
    enabled: true,
    url: trimmedUrl,
    attestation,
    missingPrerequisites: [],
    failures,
  };
}

/**
 * Redacts cookie values / authorization headers recursively before writing evidence.
 */
export function redactSensitiveEvidence(value, sensitiveSecrets = []) {
  const secretList = sensitiveSecrets.filter((s) => typeof s === 'string' && s.length >= 4);

  const scrubString = (str) => {
    let out = str;
    for (const secret of secretList) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  };

  const walk = (node, keyName = '') => {
    if (node === null || node === undefined) {
      return node;
    }
    if (/^(cookie|set-cookie|authorization|proxy-authorization|cookies)$/i.test(keyName)) {
      return '[REDACTED]';
    }
    if (typeof node === 'string') {
      return scrubString(node);
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, ''));
    }
    if (typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = walk(v, k);
      }
      return out;
    }
    return node;
  };

  return walk(value, '');
}

/**
 * Central fail-closed verdict evaluator.
 * - Never returns PASS if any prerequisite is missing, any failure exists,
 *   or any required certified check is not strictly true.
 * - FAIL takes precedence over BLOCKED when an active check failed.
 */
export function evaluateAcceptanceVerdict({
  missingPrerequisites = [],
  failures = [],
  certifiedChecks = {},
  requiredCertifiedChecks = [],
}) {
  const allMissing = [...missingPrerequisites];
  const allFailures = [...failures];

  for (const checkName of requiredCertifiedChecks) {
    if (certifiedChecks[checkName] !== true) {
      if (allMissing.length === 0) {
        allFailures.push(`Required certified check "${checkName}" was not proven true.`);
      }
    }
  }

  if (allFailures.length > 0) {
    return {
      status: 'FAIL',
      exitCode: EXIT_FAIL,
      passed: false,
      missingPrerequisites: allMissing,
      failures: allFailures,
    };
  }

  if (allMissing.length > 0) {
    return {
      status: 'BLOCKED',
      exitCode: EXIT_BLOCKED,
      passed: false,
      missingPrerequisites: allMissing,
      failures: allFailures,
    };
  }

  if (requiredCertifiedChecks.length === 0) {
    return {
      status: 'FAIL',
      exitCode: EXIT_FAIL,
      passed: false,
      missingPrerequisites: [],
      failures: ['No required certified checks were declared (fail closed).'],
    };
  }

  return {
    status: 'PASS',
    exitCode: EXIT_PASS,
    passed: true,
    missingPrerequisites: [],
    failures: [],
  };
}

export function writeJsonReport(outputDir, fileName, reportObj, sensitiveSecrets = []) {
  if (typeof outputDir !== 'string' || outputDir.trim().length === 0) {
    return null;
  }
  const dir = path.resolve(outputDir.trim());
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, fileName);
  const safe = redactSensitiveEvidence(reportObj, sensitiveSecrets);
  fs.writeFileSync(target, `${JSON.stringify(safe, null, 2)}\n`, 'utf8');
  return target;
}

/**
 * Resolves a devtools producer path either from an explicit override or from
 * `--devtools-dir` + relative producer path.
 */
export function resolveDevtoolsAssetPath(explicitPath, devtoolsDir, relativeSubpath) {
  if (typeof explicitPath === 'string' && explicitPath.trim().length > 0) {
    return path.resolve(explicitPath.trim());
  }
  if (typeof devtoolsDir === 'string' && devtoolsDir.trim().length > 0) {
    return path.resolve(devtoolsDir.trim(), relativeSubpath);
  }
  return null;
}

/**
 * Formats expected byte size into common human-readable representations
 * to independently cross-check displayed Add dialog size text.
 */
export function matchesDisplayedSizeText(displayedText, expectedBytes) {
  if (typeof displayedText !== 'string' || !Number.isFinite(expectedBytes) || expectedBytes < 0) {
    return false;
  }
  const cleaned = displayedText.replace(/,/g, '').trim();
  if (cleaned.length === 0) {
    return false;
  }

  // Exact byte match
  const exactBytesRe = new RegExp(`\\b${Math.round(expectedBytes)}\\s*(?:b|bytes?)?\\b`, 'i');
  if (exactBytesRe.test(cleaned)) {
    return true;
  }

  const unitMatch = /([0-9]+(?:\.[0-9]+)?)\s*(kb|kib|mb|mib|gb|gib|b|bytes?)\b/i.exec(cleaned);
  if (!unitMatch) {
    return false;
  }

  const num = Number(unitMatch[1]);
  const unit = unitMatch[2].toLowerCase();
  if (!Number.isFinite(num)) {
    return false;
  }

  const multipliers = {
    b: [1],
    byte: [1],
    bytes: [1],
    kb: [1000, 1024],
    kib: [1024],
    mb: [1_000_000, 1024 * 1024],
    mib: [1024 * 1024],
    gb: [1_000_000_000, 1024 * 1024 * 1024],
    gib: [1024 * 1024 * 1024],
  };

  const mults = multipliers[unit] ?? [];
  for (const m of mults) {
    const approxBytes = num * m;
    const relError = expectedBytes === 0 ? Math.abs(approxBytes) : Math.abs(approxBytes - expectedBytes) / expectedBytes;
    if (relError <= 0.05) {
      return true;
    }
  }

  return false;
}

/**
 * Normalizes a UIA control label by trimming and collapsing whitespace.
 */
export function normalizeUiLabel(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value.trim().replace(/\s+/g, ' ');
}

/**
 * Exact normalized case-insensitive label match (never loose substring matching).
 */
export function matchesExactUiLabel(candidate, allowedLabels = []) {
  const norm = normalizeUiLabel(candidate);
  if (norm.length === 0) {
    return false;
  }
  const lower = norm.toLowerCase();
  for (const lbl of allowedLabels) {
    const normLbl = normalizeUiLabel(lbl);
    if (normLbl.length > 0 && lower === normLbl.toLowerCase()) {
      return true;
    }
  }
  return false;
}

/**
 * Exact ComboBox option matcher for HTML <select> values such as
 * "Start now" / "Tải ngay" or integer connection counts like "8".
 */
export function matchesComboBoxOption(candidate, allowedLabels = [], exactIntegerValue = '') {
  if (matchesExactUiLabel(candidate, allowedLabels)) {
    return true;
  }
  if (typeof exactIntegerValue === 'string' && exactIntegerValue.trim().length > 0) {
    const norm = normalizeUiLabel(candidate);
    if (norm.length === 0) {
      return false;
    }
    const escaped = exactIntegerValue.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${escaped}(?:\\s+(?:connections?|kết nối|luồng|threads?)|\\s*\\([^\\)]*\\))?$`, 'i');
    return re.test(norm);
  }
  return false;
}

/**
 * Pure deterministic modal-scoped exact UIA control matcher (mirrors
 * win-uia-driver.ps1 Find-ExactControlsInScope for deterministic regression testing).
 *
 * Enforces:
 * - Optional modal scope filtering (`inModal === true` when `requireModalScope`)
 * - Exact normalized label match
 * - Exact ControlType match
 * - Explicit exclusion of false-matching labels & dashboard runtime IDs
 * - Visibility (offscreen rejected by default; explicit `allowOffscreenIdentity`
 *   permitted only when `requireModalScope=true` and `requireEnabled=false`),
 *   enabled, and writable-Edit guards
 * - Unique single-match assertion (fails closed on ambiguous duplicates)
 */
export function selectExactModalControl(candidates, options = {}) {
  const {
    labels = [],
    requiredControlTypes = [],
    excludedLabels = [],
    excludedRuntimeIds = [],
    requireModalScope = true,
    requireEnabled = true,
    requireWritableEdit = false,
    allowOffscreenIdentity = false,
  } = options;

  if (allowOffscreenIdentity && (requireModalScope !== true || requireEnabled !== false)) {
    return {
      ok: false,
      match: null,
      matches: [],
      excluded: [],
      reason: 'allowOffscreenIdentity is only allowed when requireModalScope=true and requireEnabled=false.',
    };
  }

  const allowOffscreen =
    allowOffscreenIdentity === true && requireModalScope === true && requireEnabled === false;
  const matches = [];
  const excluded = [];
  const allowedTypesLower = requiredControlTypes.map((t) => String(t).toLowerCase());
  const excludedRidSet = new Set(excludedRuntimeIds.map((r) => String(r)));

  for (const cand of Array.isArray(candidates) ? candidates : []) {
    if (!cand || typeof cand !== 'object') {
      continue;
    }
    const name = normalizeUiLabel(cand.name ?? '');
    const aid = normalizeUiLabel(cand.automationId ?? '');
    const ct = String(cand.controlType ?? '');
    const rid = cand.runtimeId !== undefined && cand.runtimeId !== null ? String(cand.runtimeId) : '';

    const labelOk = matchesExactUiLabel(name, labels) || matchesExactUiLabel(aid, labels);
    if (!labelOk) {
      continue;
    }

    if (requireModalScope && cand.inModal !== true) {
      excluded.push({ name, controlType: ct, reason: 'outside_modal_scope' });
      continue;
    }
    if (!allowOffscreen && cand.isOffscreen === true) {
      excluded.push({ name, controlType: ct, reason: 'offscreen' });
      continue;
    }
    if (allowedTypesLower.length > 0 && !allowedTypesLower.includes(ct.toLowerCase())) {
      excluded.push({ name, controlType: ct, reason: 'control_type_mismatch' });
      continue;
    }
    if (excludedLabels.length > 0 && matchesExactUiLabel(name, excludedLabels)) {
      excluded.push({ name, controlType: ct, reason: 'excluded_label' });
      continue;
    }
    if (rid.length > 0 && excludedRidSet.has(rid)) {
      excluded.push({ name, controlType: ct, reason: 'excluded_runtime_id' });
      continue;
    }
    if (requireEnabled && cand.isEnabled === false) {
      excluded.push({ name, controlType: ct, reason: 'disabled' });
      continue;
    }
    if (requireWritableEdit && cand.isReadOnly === true) {
      excluded.push({ name, controlType: ct, reason: 'readonly_edit' });
      continue;
    }
    matches.push(cand);
  }

  if (matches.length === 1) {
    return {
      ok: true,
      match: matches[0],
      matches,
      excluded,
      reason: null,
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      match: null,
      matches,
      excluded,
      reason: `Ambiguous selector match: found ${matches.length} controls matching exact criteria.`,
    };
  }
  return {
    ok: false,
    match: null,
    matches: [],
    excluded,
    reason: 'No unique exact control matched criteria.',
  };
}

/**
 * Resolves the user's real default Downloads directory (used by shipping App A).
 */
export function getDefaultDownloadsDir(userProfile = process.env.USERPROFILE || os.homedir()) {
  if (typeof userProfile !== 'string' || userProfile.trim().length === 0) {
    return null;
  }
  return path.join(path.resolve(userProfile.trim()), 'Downloads');
}

/**
 * Normalizes a filesystem path for exact equality comparisons across platforms.
 */
export function normalizeComparablePath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return null;
  }
  const resolved = path.resolve(rawPath.trim()).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Extracts the exact synthetic fixture filename from a QA-01 origin `ready` event.
 * Refuses empty names, directory traversal, or path separators.
 */
export function resolveExpectedFixtureFileName(readyEvent) {
  const candidates = [];
  if (typeof readyEvent?.fileName === 'string' && readyEvent.fileName.trim().length > 0) {
    candidates.push(readyEvent.fileName.trim());
  }
  if (typeof readyEvent?.name === 'string' && readyEvent.name.trim().length > 0) {
    candidates.push(readyEvent.name.trim());
  }
  if (typeof readyEvent?.url === 'string' && readyEvent.url.trim().length > 0) {
    try {
      const parsed = new URL(readyEvent.url.trim());
      const base = decodeURIComponent(path.posix.basename(parsed.pathname));
      if (base && base !== '/' && base !== '.' && base !== '..') {
        candidates.push(base.trim());
      }
    } catch {
      // Ignore invalid URL here; caller validates URL separately
    }
  }

  for (const rawName of candidates) {
    if (
      rawName.length === 0 ||
      rawName === '.' ||
      rawName === '..' ||
      rawName.includes('/') ||
      rawName.includes('\\') ||
      rawName.includes(':') ||
      CONTROL_CHAR_RE.test(rawName)
    ) {
      continue;
    }
    return rawName;
  }
  return null;
}

/**
 * Verifies the exact synthetic fixture target file (and partial companions) is
 * ABSENT in the approved download directory before starting QA-01.
 * Strictly existence-only: NEVER reads, overwrites, or removes existing files.
 */
export function checkTargetFileAbsentBeforeStart({ targetDir, fileName }) {
  if (typeof targetDir !== 'string' || targetDir.trim().length === 0) {
    return {
      absent: false,
      status: 'BLOCKED',
      targetDir: null,
      targetPath: null,
      existingFiles: [],
      reason: 'Unable to resolve approved download target directory (Downloads folder unavailable).',
    };
  }
  if (
    typeof fileName !== 'string' ||
    fileName.trim().length === 0 ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes(':') ||
    fileName === '.' ||
    fileName === '..' ||
    CONTROL_CHAR_RE.test(fileName)
  ) {
    return {
      absent: false,
      status: 'BLOCKED',
      targetDir: path.resolve(targetDir.trim()),
      targetPath: null,
      existingFiles: [],
      reason: `Invalid synthetic fixture filename "${fileName ?? ''}"; refusing to stage download.`,
    };
  }

  const resolvedDir = path.resolve(targetDir.trim());
  const cleanName = fileName.trim();
  const targetPath = path.join(resolvedDir, cleanName);
  const candidates = [
    targetPath,
    `${targetPath}.part`,
    `${targetPath}.vdm`,
    `${targetPath}.tmp`,
    `${targetPath}.download`,
  ];
  const existingFiles = candidates.filter((p) => fs.existsSync(p));
  if (existingFiles.length > 0) {
    return {
      absent: false,
      status: 'BLOCKED',
      targetDir: resolvedDir,
      targetPath,
      existingFiles,
      reason:
        `Pre-existing target file detected in approved download folder (${existingFiles.join(', ')}). ` +
        'Refusing to read, overwrite, or remove existing files. Run only when the exact fixture target is absent.',
    };
  }

  return {
    absent: true,
    status: 'OK',
    targetDir: resolvedDir,
    targetPath,
    existingFiles: [],
    reason: null,
  };
}

/**
 * Validates the read-only `Save to` metadata reported by AddDownloadWindow
 * against the explicit list of approved download directories.
 * Blocks rather than allowing writes to unapproved user paths.
 */
export function validateReportedSaveDir({ reportedSaveTo, approvedSaveDirs = [] }) {
  const normalizedApproved = approvedSaveDirs
    .filter((d) => typeof d === 'string' && d.trim().length > 0)
    .map((d) => ({
      raw: path.resolve(d.trim()),
      norm: normalizeComparablePath(d),
      leaf: path.basename(path.resolve(d.trim())).toLowerCase(),
    }));

  if (normalizedApproved.length === 0) {
    return {
      approved: false,
      status: 'BLOCKED',
      resolvedDir: null,
      reason: 'No approved save directories were configured for QA-01.',
    };
  }

  if (typeof reportedSaveTo !== 'string' || reportedSaveTo.trim().length === 0) {
    return {
      approved: true,
      status: 'OK',
      resolvedDir: null,
      reason: null,
    };
  }

  const trimmed = reportedSaveTo.trim();
  const isRooted = path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (isRooted) {
    const normReported = normalizeComparablePath(trimmed);
    const matched = normalizedApproved.find((a) => a.norm === normReported);
    if (matched) {
      return {
        approved: true,
        status: 'OK',
        resolvedDir: matched.raw,
        reason: null,
      };
    }
    return {
      approved: false,
      status: 'BLOCKED',
      resolvedDir: path.resolve(trimmed),
      reason:
        `AddDownloadWindow Save to path "${trimmed}" is outside approved download directories ` +
        `(${normalizedApproved.map((a) => a.raw).join(', ')}). Refusing to write to unapproved user path.`,
    };
  }

  const matchedByLeaf = normalizedApproved.find((a) => a.leaf === trimmed.toLowerCase());
  if (matchedByLeaf) {
    return {
      approved: true,
      status: 'OK',
      resolvedDir: matchedByLeaf.raw,
      reason: null,
    };
  }

  return {
    approved: false,
    status: 'BLOCKED',
    resolvedDir: null,
    reason:
      `AddDownloadWindow Save to metadata "${trimmed}" does not match any approved download directory ` +
      `(${normalizedApproved.map((a) => a.raw).join(', ')}). Refusing to write to unapproved user path.`,
  };
}

/**
 * Validates SQLite DB `saveDir` + exact reported output path against approved
 * directories, AddDownloadWindow `Save to` metadata, and exact synthetic fixture filename.
 * Blocks on unapproved paths rather than reading or writing outside approved targets.
 */
export function resolveAndValidateQa01OutputPath({
  downloadRow,
  reportedSaveTo = null,
  expectedFileName = null,
  approvedSaveDirs = [],
}) {
  const normalizedApproved = approvedSaveDirs
    .filter((d) => typeof d === 'string' && d.trim().length > 0)
    .map((d) => ({
      raw: path.resolve(d.trim()),
      norm: normalizeComparablePath(d),
    }));

  if (normalizedApproved.length === 0) {
    return {
      ok: false,
      status: 'BLOCKED',
      outputPath: null,
      saveDir: null,
      fileName: null,
      reason: 'No approved save directories configured; refusing to access unapproved user paths.',
    };
  }

  const rawSaveDir =
    typeof downloadRow?.saveDir === 'string' && downloadRow.saveDir.trim().length > 0
      ? downloadRow.saveDir.trim()
      : null;
  const rawOutputPath =
    typeof downloadRow?.outputPath === 'string' && downloadRow.outputPath.trim().length > 0
      ? downloadRow.outputPath.trim()
      : null;
  const rawFileName =
    typeof downloadRow?.fileName === 'string' && downloadRow.fileName.trim().length > 0
      ? downloadRow.fileName.trim()
      : null;

  const effectiveSaveDir = rawSaveDir
    ? path.resolve(rawSaveDir)
    : rawOutputPath
      ? path.dirname(path.resolve(rawOutputPath))
      : null;

  if (!effectiveSaveDir) {
    return {
      ok: false,
      status: 'FAIL',
      outputPath: null,
      saveDir: null,
      fileName: rawFileName,
      reason: 'DB download row is missing both saveDir and outputPath.',
    };
  }

  const normDbSaveDir = normalizeComparablePath(effectiveSaveDir);
  const approvedEntry = normalizedApproved.find((a) => a.norm === normDbSaveDir);
  if (!approvedEntry) {
    return {
      ok: false,
      status: 'BLOCKED',
      outputPath: null,
      saveDir: effectiveSaveDir,
      fileName: rawFileName,
      reason:
        `DB saveDir "${effectiveSaveDir}" is outside approved download directories ` +
        `(${normalizedApproved.map((a) => a.raw).join(', ')}). Refusing to access unapproved user path.`,
    };
  }

  if (typeof reportedSaveTo === 'string' && reportedSaveTo.trim().length > 0) {
    const reportedCheck = validateReportedSaveDir({ reportedSaveTo, approvedSaveDirs });
    if (!reportedCheck.approved) {
      return {
        ok: false,
        status: 'BLOCKED',
        outputPath: null,
        saveDir: effectiveSaveDir,
        fileName: rawFileName,
        reason: reportedCheck.reason,
      };
    }
    if (reportedCheck.resolvedDir && normalizeComparablePath(reportedCheck.resolvedDir) !== normDbSaveDir) {
      return {
        ok: false,
        status: 'FAIL',
        outputPath: null,
        saveDir: effectiveSaveDir,
        fileName: rawFileName,
        reason: `DB saveDir "${effectiveSaveDir}" does not match AddDownloadWindow reported Save to "${reportedSaveTo}".`,
      };
    }
  }

  let resolvedOutputPath;
  if (rawOutputPath) {
    resolvedOutputPath = path.resolve(rawOutputPath);
    if (normalizeComparablePath(path.dirname(resolvedOutputPath)) !== normDbSaveDir) {
      return {
        ok: false,
        status: 'FAIL',
        outputPath: null,
        saveDir: effectiveSaveDir,
        fileName: rawFileName,
        reason: `DB outputPath "${resolvedOutputPath}" is outside DB saveDir "${effectiveSaveDir}".`,
      };
    }
  } else {
    const chosenName = rawFileName || expectedFileName;
    if (!chosenName) {
      return {
        ok: false,
        status: 'FAIL',
        outputPath: null,
        saveDir: effectiveSaveDir,
        fileName: null,
        reason: 'DB download row is missing both outputPath and fileName.',
      };
    }
    if (
      chosenName.includes('/') ||
      chosenName.includes('\\') ||
      chosenName.includes(':') ||
      chosenName === '.' ||
      chosenName === '..' ||
      CONTROL_CHAR_RE.test(chosenName)
    ) {
      return {
        ok: false,
        status: 'FAIL',
        outputPath: null,
        saveDir: effectiveSaveDir,
        fileName: chosenName,
        reason: `DB fileName "${chosenName}" contains invalid path characters.`,
      };
    }
    resolvedOutputPath = path.join(effectiveSaveDir, chosenName);
  }

  const actualBase = path.basename(resolvedOutputPath);
  if (
    typeof expectedFileName === 'string' &&
    expectedFileName.trim().length > 0 &&
    actualBase.toLowerCase() !== expectedFileName.trim().toLowerCase()
  ) {
    return {
      ok: false,
      status: 'FAIL',
      outputPath: null,
      saveDir: effectiveSaveDir,
      fileName: actualBase,
      reason: `Reported output filename "${actualBase}" does not match exact synthetic fixture filename "${expectedFileName.trim()}".`,
    };
  }

  if (rawFileName && actualBase.toLowerCase() !== rawFileName.toLowerCase()) {
    return {
      ok: false,
      status: 'FAIL',
      outputPath: null,
      saveDir: effectiveSaveDir,
      fileName: actualBase,
      reason: `DB outputPath basename "${actualBase}" does not match DB fileName "${rawFileName}".`,
    };
  }

  return {
    ok: true,
    status: 'OK',
    outputPath: resolvedOutputPath,
    saveDir: effectiveSaveDir,
    fileName: actualBase,
    reason: null,
  };
}

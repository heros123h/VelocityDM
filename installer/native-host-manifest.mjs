import path from 'node:path';

const NATIVE_HOST_NAME = 'org.velocitydm.nmh';
const NATIVE_HOST_DESCRIPTION = 'VelocityDM Native Messaging Host';
const NATIVE_HOST_EXECUTABLE = 'velocity-nmh.exe';
const NATIVE_HOST_TYPE = 'stdio';

const ASCII_CONTROL_RE = /[\x00-\x1f\x7f]/;
const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:\\$/;
const INVALID_WIN_SEGMENT_RE = /[<>:"|?*]/;
const TRAILING_WIN_DOT_OR_SPACE_RE = /[. ]$/;
const RESERVED_WIN_DEVICE_RE =
  /^(?:CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])$/i;
const CHROMIUM_EXTENSION_ID_RE = /^[a-p]{32}$/;
const FIREFOX_EXTENSION_ID_RE =
  /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

function validateBrowser(browser) {
  if (typeof browser !== 'string' || (browser !== 'chromium' && browser !== 'firefox')) {
    throw new Error('browser must be explicitly "chromium" or "firefox".');
  }
  return browser;
}

function validateDirectory(directory) {
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new Error('directory must be a non-empty canonical Windows drive path.');
  }
  if (directory !== directory.trim() || ASCII_CONTROL_RE.test(directory)) {
    throw new Error('directory must not contain padding whitespace or control characters.');
  }
  if (directory.includes('/') || directory.endsWith('\\')) {
    throw new Error('directory must use canonical backslashes without a trailing separator.');
  }
  if (!path.win32.isAbsolute(directory)) {
    throw new Error('directory must be an absolute Windows drive path.');
  }

  const parsed = path.win32.parse(directory);
  if (!WIN_DRIVE_ROOT_RE.test(parsed.root)) {
    throw new Error('directory must be a local Windows drive path.');
  }
  if (path.win32.normalize(directory) !== directory) {
    throw new Error('directory must be a canonical Windows path without dot or duplicate segments.');
  }

  const remainder = directory.slice(parsed.root.length);
  if (remainder.length === 0) {
    throw new Error('directory must specify a subdirectory path.');
  }

  const segments = remainder.split('\\');
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      INVALID_WIN_SEGMENT_RE.test(segment) ||
      TRAILING_WIN_DOT_OR_SPACE_RE.test(segment)
    ) {
      throw new Error('directory contains an invalid path segment.');
    }

    const dotIndex = segment.indexOf('.');
    const deviceStem = (dotIndex === -1 ? segment : segment.slice(0, dotIndex)).trim();
    if (RESERVED_WIN_DEVICE_RE.test(deviceStem)) {
      throw new Error('directory contains a reserved Windows device path segment.');
    }
  }

  return directory;
}

function validateExtensionId(browser, extensionId) {
  if (
    typeof extensionId !== 'string' ||
    extensionId.length === 0 ||
    ASCII_CONTROL_RE.test(extensionId)
  ) {
    throw new Error('extensionId must be a non-empty string without control characters.');
  }

  if (browser === 'chromium') {
    if (!CHROMIUM_EXTENSION_ID_RE.test(extensionId)) {
      throw new Error('Chromium extensionId must be 32 lowercase characters in [a-p].');
    }
    return extensionId;
  }

  if (!FIREFOX_EXTENSION_ID_RE.test(extensionId)) {
    throw new Error('Firefox extensionId must be an explicit email-style add-on ID.');
  }
  return extensionId;
}

/**
 * Pure builder for VelocityDM Native Messaging host manifests (SPEC 3.3 / 5.3).
 *
 * Uses only Node.js stdlib `path.win32`. Performs no filesystem, registry,
 * browser, or process operations.
 *
 * Firefox fixture contract: accepts only explicit synthetic email-style add-on
 * IDs (e.g. `velocitydm-fixture@example.invalid`); no other Firefox ID formats
 * (such as braced GUIDs) are accepted for this fixture.
 *
 * @param {{ browser: 'chromium' | 'firefox', directory: string, extensionId: string }} options
 * @returns {{
 *   name: 'org.velocitydm.nmh',
 *   description: string,
 *   path: string,
 *   type: 'stdio',
 *   allowed_origins?: [string],
 *   allowed_extensions?: [string],
 * }}
 */
export function buildNativeHostManifest(options) {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('options must be a non-null object.');
  }

  const browser = validateBrowser(options.browser);
  const directory = validateDirectory(options.directory);
  const extensionId = validateExtensionId(browser, options.extensionId);
  const hostPath = path.win32.join(directory, NATIVE_HOST_EXECUTABLE);

  if (
    path.win32.dirname(hostPath) !== directory ||
    path.win32.basename(hostPath) !== NATIVE_HOST_EXECUTABLE
  ) {
    throw new Error('Failed to resolve canonical native host executable path.');
  }

  if (browser === 'chromium') {
    return {
      name: NATIVE_HOST_NAME,
      description: NATIVE_HOST_DESCRIPTION,
      path: hostPath,
      type: NATIVE_HOST_TYPE,
      allowed_origins: [`chrome-extension://${extensionId}/`],
    };
  }

  return {
    name: NATIVE_HOST_NAME,
    description: NATIVE_HOST_DESCRIPTION,
    path: hostPath,
    type: NATIVE_HOST_TYPE,
    allowed_extensions: [extensionId],
  };
}

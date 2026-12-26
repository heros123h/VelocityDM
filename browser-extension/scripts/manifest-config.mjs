import { Buffer } from 'node:buffer';
import { createHash, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const EXTENSION_NAME = 'VelocityDM';
export const EXTENSION_DESCRIPTION =
  'VelocityDM local download manager and video stream handoff extension';
export const EXTENSION_VERSION = '1.0.0';

export const EXTENSION_PERMISSIONS = Object.freeze([
  'storage',
  'downloads',
  'nativeMessaging',
  'cookies',
  'webRequest',
  'tabs',
]);

export const EXTENSION_HOST_PERMISSIONS = Object.freeze([
  'http://*/*',
  'https://*/*',
]);

export const FIREFOX_GECKO_ID = 'velocitydm@velocitydm.org';
export const FIREFOX_GECKO_STRICT_MIN_VERSION = '115.0';
export const FIREFOX_DATA_COLLECTION_REQUIRED = Object.freeze(['none']);

export const IDENTITY_MODE_ENV_VAR = 'VELOCITYDM_EXTENSION_IDENTITY_MODE';
export const CHROMIUM_PUBLIC_KEY_ENV_VAR = 'VELOCITYDM_CHROMIUM_PUBLIC_KEY';

export const VALID_IDENTITY_MODES = Object.freeze([
  'local',
  'release',
  'distributor',
]);

export const MIN_CHROMIUM_RSA_MODULUS_BITS = 2048;

const CHROMIUM_BROWSER_TARGETS = new Set([
  'chrome',
  'chromium',
  'edge',
  'opera',
  'brave',
]);

const BASE64_STRICT_REGEX = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Returns true if the WXT browser target is a Chromium-family target
 * eligible to receive a manifest `key` field.
 */
export function isChromiumBrowserTarget(browser) {
  return (
    typeof browser === 'string' &&
    CHROMIUM_BROWSER_TARGETS.has(browser.toLowerCase())
  );
}

/**
 * Parses VELOCITYDM_EXTENSION_IDENTITY_MODE fail-closed.
 * - Unset or empty string defaults to 'local' (local dev/unpacked build, NOT store identity).
 * - 'local' selects local dev/unpacked mode.
 * - 'release' or 'distributor' selects explicit distributor/release identity mode.
 * - Any other value throws.
 */
export function parseIdentityMode(rawMode) {
  if (rawMode === undefined || rawMode === '') {
    return 'local';
  }

  if (typeof rawMode !== 'string') {
    throw new Error(
      `Invalid ${IDENTITY_MODE_ENV_VAR}: expected a string ('local', 'release', or 'distributor').`,
    );
  }

  if (rawMode === 'local') {
    return 'local';
  }

  if (rawMode === 'release' || rawMode === 'distributor') {
    return 'release';
  }

  throw new Error(
    `Invalid ${IDENTITY_MODE_ENV_VAR} value "${rawMode}". Allowed values: 'local' (default when unset), 'release', or 'distributor'.`,
  );
}

/**
 * Returns a human-readable description of the build identity mode.
 * Explicitly distinguishes local unpacked builds from distributor/store identity
 * and warns against treating a local Chrome/Edge unpacked ID as a store ID.
 */
export function describeIdentityMode(identityMode, hasChromiumPublicKey) {
  if (identityMode === 'release') {
    return (
      'Explicit distributor/release identity build: Chromium manifest includes the externally supplied ' +
      'public SPKI key; Firefox artifact omits key and keeps Gecko ID velocitydm@velocitydm.org.'
    );
  }

  if (hasChromiumPublicKey) {
    return (
      'Local build with externally supplied Chromium public key (local pinned identity only; ' +
      'do not assume a local Chrome/Edge unpacked ID or unverified key is a store identity).'
    );
  }

  return (
    'Local development build without store/distributor identity (no Chromium manifest key emitted; ' +
    'any local Chrome/Edge unpacked ID is path-derived and must not be assumed to be a store ID).'
  );
}

/**
 * Fail-closed validator for an externally supplied Chromium manifest `key`.
 * Accepts ONLY a single-line canonical base64-encoded DER SubjectPublicKeyInfo (SPKI)
 * RSA public key (>= 2048 bits).
 * Rejects private keys, PEM headers/footers, whitespace, non-canonical base64/DER,
 * non-SPKI formats, and weak/non-RSA keys. Never generates or uses a private key.
 */
export function validateChromiumPublicKey(rawKey) {
  if (typeof rawKey !== 'string' || rawKey.length === 0) {
    throw new Error(
      `Invalid ${CHROMIUM_PUBLIC_KEY_ENV_VAR}: expected a non-empty base64-encoded DER SubjectPublicKeyInfo (SPKI) RSA public key.`,
    );
  }

  if (/private\s+key/i.test(rawKey)) {
    throw new Error(
      `Invalid ${CHROMIUM_PUBLIC_KEY_ENV_VAR}: private keys are forbidden. Supply only an externally provided base64-encoded DER SubjectPublicKeyInfo (SPKI) public key.`,
    );
  }

  if (/-----BEGIN\b|-----END\b/i.test(rawKey)) {
    throw new Error(
      `Invalid ${CHROMIUM_PUBLIC_KEY_ENV_VAR}: PEM armor is not accepted. Supply the raw single-line base64-encoded DER SubjectPublicKeyInfo (SPKI) public key string.`,
    );
  }

  if (/\s/.test(rawKey)) {
    throw new Error(
      `Invalid ${CHROMIUM_PUBLIC_KEY_ENV_VAR}: whitespace is not allowed. Supply a single-line base64-encoded DER SubjectPublicKeyInfo (SPKI) public key.`,
    );
  }

  if (rawKey.length % 4 !== 0 || !BASE64_STRICT_REGEX.test(rawKey)) {
    throw new Error(
      `Invalid ${CHROMIUM_PUBLIC_KEY_ENV_VAR}: input is not valid standard base64.`,
    );
  }

  const derBuffer = Buffer.from(rawKey, 'base64');
  if (derBuffer.length === 0 || derBuffer.toString('base64') !== rawKey) {
    throw new Error(
      `Invalid ${CHROMIUM_PUBLIC_KEY_ENV_VAR}: base64 encoding is non-canonical or has invalid padding.`,
    );
  }

  let keyObject;
  try {
    keyObject = createPublicKey({
      key: derBuffer,
      format: 'der',
      type: 'spki',
    });
  } catch {
    throw new Error(
      `Invalid ${CHROMIUM_PUBLIC_KEY_ENV_VAR}: input must be a valid DER-encoded SubjectPublicKeyInfo (SPKI) RSA public key (private keys and non-SPKI structures are rejected).`,
    );
  }

  if (keyObject.type !== 'public') {
    throw new Error(
      `Invalid ${CHROMIUM_PUBLIC_KEY_ENV_VAR}: key must be a public key.`,
    );
  }

  if (keyObject.asymmetricKeyType !== 'rsa') {
    throw new Error(
      `Invalid ${CHROMIUM_PUBLIC_KEY_ENV_VAR}: Chromium manifest key must be an RSA SubjectPublicKeyInfo (SPKI) public key (got "${String(keyObject.asymmetricKeyType)}").`,
    );
  }

  const modulusLength = keyObject.asymmetricKeyDetails?.modulusLength;
  if (
    typeof modulusLength !== 'number' ||
    modulusLength < MIN_CHROMIUM_RSA_MODULUS_BITS
  ) {
    throw new Error(
      `Invalid ${CHROMIUM_PUBLIC_KEY_ENV_VAR}: RSA public key modulus length must be at least ${MIN_CHROMIUM_RSA_MODULUS_BITS} bits (got ${String(modulusLength)}).`,
    );
  }

  const canonicalDer = keyObject.export({ format: 'der', type: 'spki' });
  if (!Buffer.isBuffer(canonicalDer) || !canonicalDer.equals(derBuffer)) {
    throw new Error(
      `Invalid ${CHROMIUM_PUBLIC_KEY_ENV_VAR}: DER encoding must be canonical SubjectPublicKeyInfo (SPKI) with no trailing bytes.`,
    );
  }

  return rawKey;
}

/**
 * Derives the deterministic 32-character Chromium extension ID (`[a-p]{32}`)
 * from a validated base64 DER SPKI public key.
 * Purely mathematical derivation from the supplied public key; does not imply
 * store publication and is never computed from a local unpacked path.
 */
export function deriveChromiumExtensionId(rawKey) {
  const validatedKey = validateChromiumPublicKey(rawKey);
  const derBuffer = Buffer.from(validatedKey, 'base64');
  const digest = createHash('sha256').update(derBuffer).digest();

  let id = '';
  for (let i = 0; i < 16; i += 1) {
    const byte = digest[i];
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

/**
 * Resolves and validates packaging identity inputs fail-closed from `env`.
 * - Default ('local'): Chromium public key is optional; if supplied, it must be valid.
 * - Explicit distributor/release ('release' | 'distributor'): Chromium public key is REQUIRED
 *   and must pass strict SPKI public-key validation.
 */
export function resolvePackagingIdentityConfig(env = process.env) {
  const identityMode = parseIdentityMode(env[IDENTITY_MODE_ENV_VAR]);
  const hasRawKey =
    Object.prototype.hasOwnProperty.call(env, CHROMIUM_PUBLIC_KEY_ENV_VAR) &&
    env[CHROMIUM_PUBLIC_KEY_ENV_VAR] !== undefined;
  const rawKey = hasRawKey ? env[CHROMIUM_PUBLIC_KEY_ENV_VAR] : undefined;

  if (identityMode === 'release') {
    if (!hasRawKey || typeof rawKey !== 'string' || rawKey.trim().length === 0) {
      throw new Error(
        `Missing required ${CHROMIUM_PUBLIC_KEY_ENV_VAR} for explicit distributor/release identity build ` +
          `(${IDENTITY_MODE_ENV_VAR}=${env[IDENTITY_MODE_ENV_VAR]}). ` +
          'Supply an externally provided base64 DER SubjectPublicKeyInfo (SPKI) RSA public key; ' +
          'never generate or use a private key, and do not assume a local Edge unpacked ID is a store ID.',
      );
    }

    const chromiumPublicKey = validateChromiumPublicKey(rawKey);
    return {
      identityMode,
      chromiumPublicKey,
      identityDescription: describeIdentityMode(identityMode, true),
    };
  }

  const chromiumPublicKey = hasRawKey
    ? validateChromiumPublicKey(rawKey)
    : undefined;

  return {
    identityMode,
    chromiumPublicKey,
    identityDescription: describeIdentityMode(
      identityMode,
      chromiumPublicKey !== undefined,
    ),
  };
}

/**
 * Builds the WXT user manifest object for the specified target browser.
 * Preserves version 1.0.0, all permissions, Firefox Gecko ID `velocitydm@velocitydm.org`,
 * and includes `key` ONLY in Chromium targets when a valid public key is supplied.
 */
export function buildExtensionManifest({ browser }, env = process.env) {
  const config = resolvePackagingIdentityConfig(env);
  const normalizedBrowser =
    typeof browser === 'string' ? browser.toLowerCase() : '';
  const isFirefox = normalizedBrowser === 'firefox';
  const isChromium = isChromiumBrowserTarget(normalizedBrowser);

  const manifest = {
    name: EXTENSION_NAME,
    description: EXTENSION_DESCRIPTION,
    version: EXTENSION_VERSION,
    permissions: [...EXTENSION_PERMISSIONS],
    host_permissions: [...EXTENSION_HOST_PERMISSIONS],
  };

  if (isChromium && config.chromiumPublicKey !== undefined) {
    manifest.key = config.chromiumPublicKey;
  }

  if (isFirefox) {
    manifest.browser_specific_settings = {
      gecko: {
        id: FIREFOX_GECKO_ID,
        strict_min_version: FIREFOX_GECKO_STRICT_MIN_VERSION,
        data_collection_permissions: {
          required: [...FIREFOX_DATA_COLLECTION_REQUIRED],
        },
      },
    };
  }

  return manifest;
}

function assertExactStringArray(actual, expected, fieldName, targetLabel) {
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    throw new Error(
      `[${targetLabel}] manifest.${fieldName} mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}.`,
    );
  }
  for (let i = 0; i < expected.length; i += 1) {
    if (actual[i] !== expected[i]) {
      throw new Error(
        `[${targetLabel}] manifest.${fieldName}[${i}] mismatch: expected "${expected[i]}", got ${JSON.stringify(actual[i])}.`,
      );
    }
  }
}

/**
 * Validates an actual generated WXT MV3 output manifest.json object fail-closed.
 */
export function validateOutputManifest(
  manifest,
  {
    target,
    expectedVersion = EXTENSION_VERSION,
    expectedChromiumKey = undefined,
  },
) {
  if (target !== 'chromium' && target !== 'firefox') {
    throw new Error(
      `Invalid output manifest target "${String(target)}": expected 'chromium' or 'firefox'.`,
    );
  }

  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(`[${target}] output manifest must be a JSON object.`);
  }

  if (manifest.manifest_version !== 3) {
    throw new Error(
      `[${target}] expected manifest_version 3, got ${JSON.stringify(manifest.manifest_version)}.`,
    );
  }

  if (manifest.name !== EXTENSION_NAME) {
    throw new Error(
      `[${target}] expected name "${EXTENSION_NAME}", got ${JSON.stringify(manifest.name)}.`,
    );
  }

  if (manifest.description !== EXTENSION_DESCRIPTION) {
    throw new Error(
      `[${target}] expected description "${EXTENSION_DESCRIPTION}", got ${JSON.stringify(manifest.description)}.`,
    );
  }

  if (manifest.version !== expectedVersion) {
    throw new Error(
      `[${target}] expected version "${expectedVersion}", got ${JSON.stringify(manifest.version)}.`,
    );
  }

  assertExactStringArray(
    manifest.permissions,
    EXTENSION_PERMISSIONS,
    'permissions',
    target,
  );
  assertExactStringArray(
    manifest.host_permissions,
    EXTENSION_HOST_PERMISSIONS,
    'host_permissions',
    target,
  );

  if (
    manifest.action?.default_popup !== 'popup.html' ||
    manifest.action?.default_title !== EXTENSION_NAME
  ) {
    throw new Error(
      `[${target}] expected action.default_popup="popup.html" and action.default_title="${EXTENSION_NAME}".`,
    );
  }

  const hasVideoOverlayContentScript =
    Array.isArray(manifest.content_scripts) &&
    manifest.content_scripts.some(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        entry.run_at === 'document_idle' &&
        Array.isArray(entry.js) &&
        entry.js.includes('content-scripts/video-overlay.js') &&
        Array.isArray(entry.matches) &&
        entry.matches.length === EXTENSION_HOST_PERMISSIONS.length &&
        entry.matches.every(
          (pattern, index) => pattern === EXTENSION_HOST_PERMISSIONS[index],
        ),
    );

  if (!hasVideoOverlayContentScript) {
    throw new Error(
      `[${target}] expected content_scripts entry for content-scripts/video-overlay.js with http/https matches at document_idle.`,
    );
  }

  const hasKeyProp =
    Object.prototype.hasOwnProperty.call(manifest, 'key') &&
    manifest.key !== undefined;

  if (target === 'chromium') {
    if (manifest.background?.service_worker !== 'background.js') {
      throw new Error(
        `[chromium] expected background.service_worker="background.js", got ${JSON.stringify(manifest.background)}.`,
      );
    }

    if (
      Object.prototype.hasOwnProperty.call(manifest, 'browser_specific_settings') &&
      manifest.browser_specific_settings !== undefined
    ) {
      throw new Error(
        '[chromium] output manifest must not include browser_specific_settings.',
      );
    }

    if (expectedChromiumKey !== undefined) {
      const validatedExpected = validateChromiumPublicKey(expectedChromiumKey);
      if (!hasKeyProp || typeof manifest.key !== 'string') {
        throw new Error(
          '[chromium] output manifest is missing the expected public manifest key.',
        );
      }
      validateChromiumPublicKey(manifest.key);
      if (manifest.key !== validatedExpected) {
        throw new Error(
          '[chromium] output manifest key does not match the externally supplied public key.',
        );
      }
    } else if (hasKeyProp) {
      throw new Error(
        '[chromium] local output manifest must not include a manifest key when none was supplied.',
      );
    }
  } else {
    if (
      !Array.isArray(manifest.background?.scripts) ||
      !manifest.background.scripts.includes('background.js')
    ) {
      throw new Error(
        `[firefox] expected background.scripts to include "background.js", got ${JSON.stringify(manifest.background)}.`,
      );
    }

    if (hasKeyProp) {
      throw new Error(
        '[firefox] output manifest must never include Chromium manifest key.',
      );
    }

    const gecko = manifest.browser_specific_settings?.gecko;
    if (gecko?.id !== FIREFOX_GECKO_ID) {
      throw new Error(
        `[firefox] expected browser_specific_settings.gecko.id="${FIREFOX_GECKO_ID}", got ${JSON.stringify(gecko?.id)}.`,
      );
    }

    if (gecko?.strict_min_version !== FIREFOX_GECKO_STRICT_MIN_VERSION) {
      throw new Error(
        `[firefox] expected browser_specific_settings.gecko.strict_min_version="${FIREFOX_GECKO_STRICT_MIN_VERSION}", got ${JSON.stringify(gecko?.strict_min_version)}.`,
      );
    }

    assertExactStringArray(
      gecko?.data_collection_permissions?.required,
      FIREFOX_DATA_COLLECTION_REQUIRED,
      'browser_specific_settings.gecko.data_collection_permissions.required',
      'firefox',
    );
  }

  return manifest;
}

/**
 * Reads and validates both actual WXT output manifests on disk under `extensionRoot/.output`.
 */
export function readAndValidateOutputManifests({
  extensionRoot,
  expectedVersion = EXTENSION_VERSION,
  expectedChromiumKey = undefined,
  readJsonFile = (filePath) => JSON.parse(readFileSync(filePath, 'utf8')),
}) {
  const chromiumManifestPath = path.join(
    extensionRoot,
    '.output',
    'chrome-mv3',
    'manifest.json',
  );
  const firefoxManifestPath = path.join(
    extensionRoot,
    '.output',
    'firefox-mv3',
    'manifest.json',
  );

  const chromiumManifest = validateOutputManifest(
    readJsonFile(chromiumManifestPath),
    {
      target: 'chromium',
      expectedVersion,
      expectedChromiumKey,
    },
  );

  const firefoxManifest = validateOutputManifest(
    readJsonFile(firefoxManifestPath),
    {
      target: 'firefox',
      expectedVersion,
    },
  );

  return {
    chromiumManifestPath,
    firefoxManifestPath,
    chromiumManifest,
    firefoxManifest,
  };
}

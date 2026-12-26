/**
 * UI-03 model for the Add Download window (SPEC 4.2 / 5.2).
 *
 * Pure and side-effect free: no network, no storage, no logging, no imports.
 * Node runs this file directly through type stripping in the unit tests, so it
 * only uses erasable TypeScript syntax (no enums, namespaces or parameter
 * properties) and imports nothing.
 *
 * The URL is returned exactly as the user supplied it, apart from trimming
 * surrounding whitespace. Signed links (S3/CDN tokens, HMAC signatures) break
 * if the query string is re-encoded, re-ordered or normalized, so the WHATWG
 * parser is only used to *check* the input. Its `href` is never returned.
 */

/** Why an input was rejected. UI code maps these to localized copy. */
export type AddDownloadUrlError =
  | 'empty'
  | 'controlCharacter'
  | 'whitespace'
  | 'unsupportedScheme'
  | 'malformed'
  | 'missingHost'
  | 'credentials'
  | 'fragment';

export type AddDownloadUrlValidation =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly error: AddDownloadUrlError };

/** C0 controls, DEL and C1 controls. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Invisible format characters that can disguise what a link points to:
 * zero-width characters, LRM/RLM, bidi embeddings/overrides/isolates and
 * invisible operators.
 */
const INVISIBLE_CHARACTER = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/;

/** Any Unicode whitespace (includes NBSP, en/em spaces, U+2028/2029, U+3000, BOM). */
const WHITESPACE = /\s/;

/** Literal `http://` or `https://`. Scheme letters are case-insensitive per RFC 3986. */
const HTTP_PREFIX = /^https?:\/\//i;

/** Something that looks like a scheme followed by ":". */
const ANY_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** `http:` / `https:` without checking what follows. */
const HTTP_SCHEME = /^https?:/i;

function reject(error: AddDownloadUrlError): AddDownloadUrlValidation {
  return { ok: false, error };
}

/**
 * Host part of an authority (userinfo already excluded), without the port.
 * Returns null when an IPv6 literal is not closed.
 */
function hostOf(authority: string): string | null {
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    return close === -1 ? null : authority.slice(0, close + 1);
  }
  const colon = authority.indexOf(':');
  return colon === -1 ? authority : authority.slice(0, colon);
}

/**
 * Validates a user-supplied download address and says why it was rejected.
 *
 * Accepts only absolute `http://` / `https://` URLs with a host name, no
 * userinfo (credentials), no fragment, no whitespace and no control or
 * invisible characters. On success `url` is the trimmed input, unchanged.
 */
export function validateAddDownloadUrl(raw: string): AddDownloadUrlValidation {
  const url = raw.trim();

  if (url === '') {
    return reject('empty');
  }
  if (CONTROL_CHARACTER.test(url) || INVISIBLE_CHARACTER.test(url)) {
    return reject('controlCharacter');
  }
  if (WHITESPACE.test(url)) {
    return reject('whitespace');
  }

  const prefix = HTTP_PREFIX.exec(url);
  if (prefix === null) {
    // "ftp:", "javascript:", "httpx:" ... versus "http:host", "https:/host",
    // or a relative reference with no scheme at all.
    if (ANY_SCHEME.test(url) && !HTTP_SCHEME.test(url)) {
      return reject('unsupportedScheme');
    }
    return reject('malformed');
  }

  // The WHATWG parser silently turns "\" into "/" for http(s), which would make
  // the returned string differ from what is actually requested.
  if (url.includes('\\')) {
    return reject('malformed');
  }

  // An unescaped "#" always starts a fragment. Fragments are never sent to the
  // server, so a link that has one is ambiguous; reject even an empty one.
  if (url.includes('#')) {
    return reject('fragment');
  }

  const rest = url.slice(prefix[0].length);
  const authorityEnd = rest.search(/[/?]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);

  // "@" in the authority means userinfo ("user:pass@", "@host", or the
  // "trusted.test@evil.test" spoof). "@" later in the path or query is fine.
  if (authority.includes('@')) {
    return reject('credentials');
  }

  const host = hostOf(authority);
  if (host === null) {
    return reject('malformed');
  }
  if (host === '') {
    return reject('missingHost');
  }

  // Final check with the platform parser: invalid host code points, bad ports,
  // malformed IPv6/IPv4 literals and so on. The parsed value is not returned.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return reject('malformed');
  }

  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.hostname === '') {
    return reject('malformed');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return reject('credentials');
  }
  if (parsed.hash !== '') {
    return reject('fragment');
  }

  return { ok: true, url };
}

/**
 * Returns the trimmed URL exactly as supplied, or null when it is not an
 * acceptable download address. See {@link validateAddDownloadUrl}.
 */
export function parseAddDownloadUrl(raw: string): string | null {
  const result = validateAddDownloadUrl(raw);
  return result.ok ? result.url : null;
}

// ---------------------------------------------------------------------------
// Probe (link check) presentation state
// ---------------------------------------------------------------------------

/**
 * The part of a probe result the Add Download window displays. It is a
 * structural subset of `ProbeResult` from the frozen contracts, so the parent
 * can pass a real `ProbeResult` straight through. `url` / `finalUrl` are left
 * out on purpose so the window never echoes a (possibly signed) link.
 */
export interface AddDownloadProbeSummary {
  readonly suggestedFileName: string;
  readonly suggestedSaveDir: string;
  readonly totalBytes: number | null;
  readonly resumable: boolean;
  /**
   * Present only when the engine routed the link to a media engine
   * (`hls_dash` / `ytdlp`, Milestone B). Ordinary multipart links never carry
   * it, so their summary keeps exactly the four fields above. For media,
   * `suggestedFileName` is an extension-less stem; the chosen format decides
   * the published extension.
   */
  readonly media?: AddDownloadMediaSummary;
}

/** Engines whose probe results carry typed media formats. */
export type AddDownloadMediaEngine = 'hls_dash' | 'ytdlp';

/**
 * One decoded `MediaFormatOption`. Every field was type-checked by the probe
 * bridge; optional wire fields are normalised to null.
 */
export interface AddDownloadMediaFormat {
  /** Opaque id the engine offered; sent back unchanged as `mediaFormatId`. */
  readonly formatId: string;
  readonly label: string;
  /** Published file extension for this selection (`mp4`, `mp3`, ...). */
  readonly ext: string;
  readonly resolution: string | null;
  readonly fps: number | null;
  readonly estimatedBytes: number | null;
  readonly audioOnly: boolean;
}

export interface AddDownloadMediaSummary {
  readonly engineKind: AddDownloadMediaEngine;
  readonly title: string | null;
  readonly durationSec: number | null;
  /** At least one entry; ids are unique; engine order (best first). */
  readonly formats: readonly AddDownloadMediaFormat[];
}

/**
 * Parent-injected link check. Receives the validated URL exactly as supplied
 * and an AbortSignal that fires when the user edits the URL, starts another
 * check, or the window unmounts.
 */
export type AddDownloadProbeHandler = (
  url: string,
  signal: AbortSignal,
) => Promise<AddDownloadProbeSummary>;

export type AddDownloadProbeState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'probing' }
  | { readonly kind: 'succeeded'; readonly result: AddDownloadProbeSummary }
  | { readonly kind: 'failed' };

export const IDLE_PROBE_STATE: AddDownloadProbeState = { kind: 'idle' };

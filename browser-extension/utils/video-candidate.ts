export type VideoCandidateKind = 'hls' | 'dash' | 'mp4' | 'webm';

export interface VideoCandidateInput {
  pathname: string;
  contentType?: string;
  contentLength?: number;
}

const DIRECT_VIDEO_MIN_EXCLUSIVE_BYTES = 1_000_000;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const HTTP_TOKEN_CHAR_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/;

const ALLOWED_MIME_TYPES: Readonly<
  Record<VideoCandidateKind, ReadonlySet<string>>
> = {
  hls: new Set(['application/vnd.apple.mpegurl', 'application/x-mpegurl']),
  dash: new Set(['application/dash+xml']),
  mp4: new Set(['video/mp4']),
  webm: new Set(['video/webm']),
};

function isAsciiHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function hasMalformedPercentEscape(pathname: string): boolean {
  for (let i = 0; i < pathname.length; i += 1) {
    if (pathname.charCodeAt(i) === 0x25) {
      if (
        i + 2 >= pathname.length ||
        !isAsciiHexDigit(pathname.charCodeAt(i + 1)) ||
        !isAsciiHexDigit(pathname.charCodeAt(i + 2))
      ) {
        return true;
      }
      i += 2;
    }
  }
  return false;
}

function classifyPathname(pathname: string): VideoCandidateKind | null {
  if (
    typeof pathname !== 'string' ||
    !pathname.startsWith('/') ||
    pathname.includes('//') ||
    pathname.includes('?') ||
    pathname.includes('#') ||
    pathname.includes('\\') ||
    CONTROL_CHAR_RE.test(pathname) ||
    hasMalformedPercentEscape(pathname)
  ) {
    return null;
  }

  const lastSlashIndex = pathname.lastIndexOf('/');
  const fileName = pathname.slice(lastSlashIndex + 1);
  if (fileName.length === 0) {
    return null;
  }

  const lastDotIndex = fileName.lastIndexOf('.');
  if (lastDotIndex <= 0) {
    return null;
  }

  const baseName = fileName.slice(0, lastDotIndex);
  if (baseName.trim().length === 0 || /^\.+$/.test(baseName)) {
    return null;
  }

  const extension = fileName.slice(lastDotIndex + 1).toLowerCase();
  switch (extension) {
    case 'm3u8':
      return 'hls';
    case 'mpd':
      return 'dash';
    case 'mp4':
      return 'mp4';
    case 'webm':
      return 'webm';
    default:
      return null;
  }
}

function isAllowedContentType(
  kind: VideoCandidateKind,
  contentType: string | undefined,
): boolean {
  if (contentType === undefined) {
    return true;
  }
  if (typeof contentType !== 'string' || CONTROL_CHAR_RE.test(contentType)) {
    return false;
  }

  const length = contentType.length;
  let index = 0;

  const skipSpaces = (): void => {
    while (index < length && contentType.charCodeAt(index) === 0x20) {
      index += 1;
    }
  };

  skipSpaces();

  const typeStart = index;
  while (index < length && HTTP_TOKEN_CHAR_RE.test(contentType.charAt(index))) {
    index += 1;
  }
  if (index === typeStart || index >= length || contentType.charAt(index) !== '/') {
    return false;
  }
  index += 1;

  const subtypeStart = index;
  while (index < length && HTTP_TOKEN_CHAR_RE.test(contentType.charAt(index))) {
    index += 1;
  }
  if (index === subtypeStart) {
    return false;
  }

  const essence = contentType.slice(typeStart, index).toLowerCase();
  if (!ALLOWED_MIME_TYPES[kind].has(essence)) {
    return false;
  }

  skipSpaces();

  while (index < length) {
    if (contentType.charAt(index) !== ';') {
      return false;
    }
    index += 1;
    skipSpaces();

    const nameStart = index;
    while (index < length && HTTP_TOKEN_CHAR_RE.test(contentType.charAt(index))) {
      index += 1;
    }
    if (index === nameStart || index >= length || contentType.charAt(index) !== '=') {
      return false;
    }
    index += 1;

    if (index >= length) {
      return false;
    }

    if (contentType.charAt(index) === '"') {
      index += 1;
      let closed = false;
      while (index < length) {
        const ch = contentType.charAt(index);
        if (ch === '\\') {
          index += 1;
          if (index >= length) {
            return false;
          }
          const escapedCode = contentType.charCodeAt(index);
          if (escapedCode < 0x20 || escapedCode > 0x7e) {
            return false;
          }
          index += 1;
        } else if (ch === '"') {
          index += 1;
          closed = true;
          break;
        } else {
          const code = contentType.charCodeAt(index);
          if (code < 0x20 || code > 0x7e) {
            return false;
          }
          index += 1;
        }
      }
      if (!closed) {
        return false;
      }
    } else {
      const valueStart = index;
      while (index < length && HTTP_TOKEN_CHAR_RE.test(contentType.charAt(index))) {
        index += 1;
      }
      if (index === valueStart) {
        return false;
      }
    }

    skipSpaces();
  }

  return true;
}

function isAllowedContentLength(
  kind: VideoCandidateKind,
  contentLength: number | undefined,
): boolean {
  if (kind === 'mp4' || kind === 'webm') {
    return (
      typeof contentLength === 'number' &&
      Number.isSafeInteger(contentLength) &&
      contentLength > DIRECT_VIDEO_MIN_EXCLUSIVE_BYTES
    );
  }

  if (contentLength === undefined) {
    return true;
  }

  return (
    typeof contentLength === 'number' &&
    Number.isSafeInteger(contentLength) &&
    contentLength > 0
  );
}

/**
 * Pure offline classifier for synthetic video candidate metadata (SPEC 5.3 EXT-08A / EXT-08H).
 *
 * Input assumptions:
 * - `pathname`: pre-parsed canonical single-slash pathname without `//`, `?`, `#`, `\`,
 *   or ASCII control characters. Percent-escapes are validated syntactically (`%XX` hex)
 *   and kept literal without decoding.
 * - `contentType`: optional single HTTP media type; when supplied, the entire value must
 *   be free of ASCII control characters and match `type/subtype` plus valid `; name=value`
 *   parameters (RFC 9110 token or printable ASCII quoted-string values).
 * - `contentLength`: optional for manifests (`hls`/`dash`), where a supplied value must be
 *   a positive safe integer (`> 0`, rejecting explicitly empty `0`-byte manifests); required
 *   for direct video (`mp4`/`webm`) and must be a safe integer strictly above 1,000,000 bytes.
 */
export function classifyVideoCandidate(
  input: VideoCandidateInput,
): VideoCandidateKind | null {
  if (typeof input !== 'object' || input === null) {
    return null;
  }

  const kind = classifyPathname(input.pathname);
  if (kind === null) {
    return null;
  }

  if (!isAllowedContentType(kind, input.contentType)) {
    return null;
  }

  if (!isAllowedContentLength(kind, input.contentLength)) {
    return null;
  }

  return kind;
}

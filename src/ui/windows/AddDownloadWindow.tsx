import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type CSSProperties,
  type FormEvent,
} from 'react';
import { useI18n, type Locale } from '../i18n';
import {
  IDLE_PROBE_STATE,
  validateAddDownloadUrl,
  type AddDownloadMediaFormat,
  type AddDownloadMediaSummary,
  type AddDownloadProbeHandler,
  type AddDownloadProbeState,
  type AddDownloadProbeSummary,
  type AddDownloadUrlError,
} from './add-download-model';
import {
  canSubmit,
  createSubmitController,
  type CreateSubmitController,
  type CreateSubmitInput,
  type CreateSubmitState,
} from './create-submit-model';
import {
  connectionOptions,
  displayedFileName,
  findMediaFormat,
  initialConnections,
  initialMediaFormatId,
  parseStartChoice,
  prepareDraft,
  type CreateDraftBlock,
  type CreateDraftPreparation,
  type CreateDraftSource,
  type CreateStartChoice,
} from './create-draft-model';

// ---------------------------------------------------------------------------
// Copy (English / Vietnamese)
//
// Kept local because UI-03 may only touch this file and the model. Every
// locale must provide every key; a missing one fails the typecheck. None of
// these strings include the user's URL, so nothing the user typed is echoed
// in errors or status text.
// ---------------------------------------------------------------------------

interface AddDownloadCopy {
  readonly title: string;
  readonly urlLabel: string;
  readonly urlHint: string;
  readonly probe: string;
  readonly cancel: string;
  readonly probeNotConnected: string;
  readonly probing: string;
  readonly probeSucceeded: string;
  readonly probeFailed: string;
  readonly errors: Readonly<Record<AddDownloadUrlError, string>>;
  readonly result: {
    readonly heading: string;
    readonly fileName: string;
    readonly saveDir: string;
    readonly size: string;
    readonly sizeUnknown: string;
    readonly resumable: string;
    readonly yes: string;
    readonly no: string;
    readonly addNotConnected: string;
    /** Media links only. */
    readonly title: string;
    readonly quality: string;
    readonly qualityPlaceholder: string;
    readonly qualityHint: string;
    readonly audioOnly: string;
    /** Prefix for an engine size estimate (no exact size known). */
    readonly approx: string;
  };
  readonly create: {
    readonly action: string;
    readonly needsUrl: string;
    readonly urlMismatch: string;
    readonly probeUnavailable: string;
    readonly needsProbe: string;
    readonly destinationMismatch: string;
    readonly unreadable: string;
    readonly needsFormat: string;
    readonly formatMismatch: string;
    readonly needsStartChoice: string;
    readonly draftRefused: string;
    readonly submitting: string;
    readonly accepted: string;
    readonly failed: string;
  };
  readonly draft: {
    readonly startLabel: string;
    readonly startPlaceholder: string;
    readonly startNow: string;
    readonly addToQueue: string;
    readonly connectionsLabel: string;
  };
  /** Browser hand-off details (display only). */
  readonly source: {
    readonly heading: string;
    readonly notice: string;
    /** Browser-authorized hand-off (QA-02). */
    readonly session: string;
    readonly site: string;
    readonly page: string;
    readonly fileName: string;
    readonly type: string;
    readonly size: string;
    readonly kind: string;
    readonly kinds: Readonly<Record<AddDownloadSourceKind, string>>;
  };
}

const COPY: Readonly<Record<Locale, AddDownloadCopy>> = {
  en: {
    title: 'Add download',
    urlLabel: 'Download address (URL)',
    urlHint:
      'Paste an http:// or https:// link. Spaces before and after it are removed; nothing else is changed, so signed links keep working.',
    probe: 'Check link',
    cancel: 'Cancel',
    probeNotConnected:
      'Link checking isn’t connected yet, so this window can’t contact the download engine.',
    probing: 'Checking link…',
    probeSucceeded: 'Link checked.',
    probeFailed: 'Couldn’t check this link. Review the address and try again.',
    errors: {
      empty: 'Enter a download address.',
      controlCharacter: 'The address contains hidden or control characters. Paste it again.',
      whitespace: 'The address can’t contain spaces or line breaks.',
      unsupportedScheme: 'Only http:// and https:// addresses are supported.',
      malformed:
        'This isn’t a valid web address. Enter the full address, starting with http:// or https://.',
      missingHost: 'The address is missing a host name.',
      credentials:
        'Addresses with a user name or password aren’t supported. Remove the part before “@” in the host.',
      fragment: 'Remove the “#” part from the end of the address.',
    },
    result: {
      heading: 'Link details',
      fileName: 'File name',
      saveDir: 'Save to',
      size: 'Size',
      sizeUnknown: 'Unknown',
      resumable: 'Can resume',
      yes: 'Yes',
      no: 'No',
      addNotConnected: 'Adding downloads isn’t available in this window yet.',
      title: 'Title',
      quality: 'Quality',
      qualityPlaceholder: 'Choose a quality…',
      qualityHint: 'The file type and name follow the quality you choose.',
      audioOnly: 'audio only',
      approx: 'about',
    },
    create: {
      action: 'Add to download list',
      needsUrl: 'Enter a valid download address above to add it.',
      urlMismatch:
        'The address above doesn’t match the prepared download, so it can’t be added from here.',
      probeUnavailable:
        'Adding needs a successful link check, and link checking isn’t connected, so this download can’t be added from here.',
      needsProbe:
        'Check the link above first. Adding is available only after the current address has been checked successfully.',
      destinationMismatch:
        'The file name or folder shown above doesn’t exactly match the prepared download, so it can’t be added from here.',
      unreadable: 'The prepared download couldn’t be read safely, so it can’t be added from here.',
      needsFormat: 'Choose one of the qualities offered for this link.',
      formatMismatch:
        'The selected quality doesn’t match the prepared download, so it can’t be added from here.',
      needsStartChoice: 'Choose whether to start the download now or add it to the queue.',
      draftRefused:
        'The checked link details can’t be used to add this download. Check the link again.',
      submitting: 'Adding download…',
      accepted: 'Added to the download list. Follow its progress there.',
      failed: 'Couldn’t add this download. Try again.',
    },
    draft: {
      startLabel: 'When added',
      startPlaceholder: 'Choose…',
      startNow: 'Start now',
      addToQueue: 'Add to queue',
      connectionsLabel: 'Connections',
    },
    source: {
      heading: 'Sent from your browser',
      notice:
        'Your browser handed this download to VelocityDM. Check the link, then add it.',
      session:
        'Your browser also shared its sign-in for this exact link. VelocityDM keeps it in memory only and uses it just for this download.',
      site: 'Site',
      page: 'Page',
      fileName: 'Suggested name',
      type: 'Type',
      size: 'Size',
      kind: 'Kind',
      kinds: { download: 'File download', media_stream: 'Media stream', social_video: 'Video page' },
    },
  },
  vi: {
    title: 'Thêm tải xuống',
    urlLabel: 'Địa chỉ tải xuống (URL)',
    urlHint:
      'Dán liên kết http:// hoặc https://. Khoảng trắng ở đầu và cuối sẽ được bỏ đi; phần còn lại không bị thay đổi, nên liên kết có chữ ký vẫn dùng được.',
    probe: 'Kiểm tra liên kết',
    cancel: 'Hủy',
    probeNotConnected:
      'Chưa kết nối tính năng kiểm tra liên kết, nên cửa sổ này chưa thể liên hệ với trình tải xuống.',
    probing: 'Đang kiểm tra liên kết…',
    probeSucceeded: 'Đã kiểm tra liên kết.',
    probeFailed: 'Không kiểm tra được liên kết này. Hãy xem lại địa chỉ rồi thử lại.',
    errors: {
      empty: 'Hãy nhập địa chỉ tải xuống.',
      controlCharacter: 'Địa chỉ chứa ký tự ẩn hoặc ký tự điều khiển. Hãy dán lại.',
      whitespace: 'Địa chỉ không được chứa khoảng trắng hoặc xuống dòng.',
      unsupportedScheme: 'Chỉ hỗ trợ địa chỉ http:// và https://.',
      malformed:
        'Đây không phải là địa chỉ web hợp lệ. Hãy nhập đầy đủ địa chỉ, bắt đầu bằng http:// hoặc https://.',
      missingHost: 'Địa chỉ thiếu tên máy chủ.',
      credentials:
        'Không hỗ trợ địa chỉ có tên người dùng hoặc mật khẩu. Hãy xóa phần trước dấu “@” trong tên máy chủ.',
      fragment: 'Hãy xóa phần “#” ở cuối địa chỉ.',
    },
    result: {
      heading: 'Thông tin liên kết',
      fileName: 'Tên tệp',
      saveDir: 'Lưu vào',
      size: 'Kích thước',
      sizeUnknown: 'Không rõ',
      resumable: 'Có thể tải tiếp',
      yes: 'Có',
      no: 'Không',
      addNotConnected: 'Cửa sổ này chưa hỗ trợ thêm tải xuống.',
      title: 'Tiêu đề',
      quality: 'Chất lượng',
      qualityPlaceholder: 'Chọn chất lượng…',
      qualityHint: 'Loại tệp và tên tệp sẽ theo chất lượng bạn chọn.',
      audioOnly: 'chỉ âm thanh',
      approx: 'khoảng',
    },
    create: {
      action: 'Thêm vào danh sách tải',
      needsUrl: 'Hãy nhập địa chỉ tải xuống hợp lệ ở trên để thêm.',
      urlMismatch:
        'Địa chỉ ở trên không khớp với tải xuống đã được chuẩn bị, nên chưa thể thêm từ đây.',
      probeUnavailable:
        'Cần kiểm tra liên kết thành công trước khi thêm, nhưng tính năng kiểm tra liên kết chưa được kết nối, nên chưa thể thêm tải xuống này từ đây.',
      needsProbe:
        'Hãy kiểm tra liên kết ở trên trước. Chỉ có thể thêm sau khi địa chỉ hiện tại được kiểm tra thành công.',
      destinationMismatch:
        'Tên tệp hoặc thư mục hiển thị ở trên không khớp chính xác với tải xuống đã được chuẩn bị, nên chưa thể thêm từ đây.',
      unreadable: 'Không thể đọc an toàn thông tin tải xuống đã được chuẩn bị, nên chưa thể thêm từ đây.',
      needsFormat: 'Hãy chọn một trong các mức chất lượng được cung cấp cho liên kết này.',
      formatMismatch:
        'Chất lượng đã chọn không khớp với tải xuống đã được chuẩn bị, nên chưa thể thêm từ đây.',
      needsStartChoice: 'Hãy chọn tải ngay hoặc thêm vào hàng đợi.',
      draftRefused:
        'Không thể dùng thông tin liên kết đã kiểm tra để thêm tải xuống này. Hãy kiểm tra lại liên kết.',
      submitting: 'Đang thêm tải xuống…',
      accepted: 'Đã thêm vào danh sách tải xuống. Theo dõi tiến trình ở đó.',
      failed: 'Không thêm được tải xuống này. Hãy thử lại.',
    },
    draft: {
      startLabel: 'Khi thêm',
      startPlaceholder: 'Chọn…',
      startNow: 'Tải ngay',
      addToQueue: 'Thêm vào hàng đợi',
      connectionsLabel: 'Số kết nối',
    },
    source: {
      heading: 'Được gửi từ trình duyệt',
      notice:
        'Trình duyệt đã chuyển tải xuống này cho VelocityDM. Hãy kiểm tra liên kết rồi thêm.',
      session:
        'Trình duyệt cũng chia sẻ phiên đăng nhập cho đúng liên kết này. VelocityDM chỉ giữ nó trong bộ nhớ và chỉ dùng cho mục tải này.',
      site: 'Trang web',
      page: 'Trang',
      fileName: 'Tên gợi ý',
      type: 'Loại',
      size: 'Kích thước',
      kind: 'Dạng',
      kinds: { download: 'Tải tệp', media_stream: 'Luồng media', social_video: 'Trang video' },
    },
  },
};

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

const BYTE_UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte', 'petabyte'] as const;

/** Decimal (SI) size, localized via Intl. Null when the size is unknown or invalid. */
function formatByteSize(bytes: number | null, locale: Locale): string | null {
  if (bytes === null || !Number.isSafeInteger(bytes) || bytes < 0) {
    return null;
  }
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1000 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1000;
    unitIndex += 1;
  }
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: BYTE_UNITS[unitIndex],
    unitDisplay: 'short',
    maximumFractionDigits: unitIndex === 0 ? 0 : 1,
  }).format(value);
}

/** Field-by-field copy of the decoded media part (see probe-bridge). */
function snapshotMediaSummary(media: AddDownloadMediaSummary): AddDownloadMediaSummary {
  return {
    engineKind: media.engineKind,
    title: media.title,
    durationSec: media.durationSec,
    formats: media.formats.map(
      (format): AddDownloadMediaFormat => ({
        formatId: format.formatId,
        label: format.label,
        ext: format.ext,
        resolution: format.resolution,
        fps: format.fps,
        estimatedBytes: format.estimatedBytes,
        audioOnly: format.audioOnly,
      }),
    ),
  };
}

/**
 * Shallow copy of only the fields this window displays. The parent may pass a
 * full `ProbeResult`; copying keeps `url` / `finalUrl` (possibly signed links)
 * and anything else out of component state. Ordinary links keep exactly the
 * four base fields; media links (Milestone B) also keep the decoded `media`
 * part, which the quality selector and the draft need.
 */
function snapshotProbeSummary(result: AddDownloadProbeSummary): AddDownloadProbeSummary {
  const base: AddDownloadProbeSummary = {
    suggestedFileName: result.suggestedFileName,
    suggestedSaveDir: result.suggestedSaveDir,
    totalBytes: result.totalBytes,
    resumable: result.resumable,
  };
  return result.media === undefined ? base : { ...base, media: snapshotMediaSummary(result.media) };
}

/** One quality option: the engine's label, the file type, audio-only and size estimate. */
function mediaFormatOptionLabel(format: AddDownloadMediaFormat, copy: AddDownloadCopy, locale: Locale): string {
  const parts = [format.label];
  const ext = format.ext.toUpperCase();
  if (!format.label.toUpperCase().includes(ext)) parts.push(ext);
  if (format.audioOnly) parts.push(copy.result.audioOnly);
  const size = formatByteSize(format.estimatedBytes, locale);
  if (size !== null) parts.push(`${copy.result.approx} ${size}`);
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// Create submit (optional)
// ---------------------------------------------------------------------------

/**
 * The create handler the submit controller accepts. Derived from the model so
 * this window imports no adapter or IPC module, not even for types.
 */
export type AddDownloadCreateHandler = Parameters<typeof createSubmitController>[0];

/**
 * A fully prepared create request supplied by the parent. The window never
 * fills in, guesses or rewrites any field (URL, file name, save folder,
 * category, engine, start/queue choice). On each click the window takes one
 * deep, frozen, data-only copy of `input` (see `snapshotPreparedInput`): an
 * accessor property, a non-plain object, or anything else it can't copy
 * safely keeps adding disabled. That copy, never the parent's object, is
 * checked and passed to `onCreate`, and only when all of these hold (see
 * `findCreateBlock`):
 *
 * - the validated URL in the field equals `input.url` character for character;
 * - a link check for that exact URL has succeeded in this window with the
 *   current `onProbe` handler (no check handler, a check in flight, a failed
 *   check, a check of an earlier address, or a check made by a handler that
 *   has since been replaced all block adding);
 * - the folder and file name shown from that check equal `input.saveDir` and
 *   `input.fileName` with plain string equality (no case folding, separator,
 *   trailing-slash or path-alias relaxation), and neither is empty, so the
 *   window never submits to a destination other than the one on screen.
 */
export interface AddDownloadCreateSubmit {
  readonly input: CreateSubmitInput;
  readonly onCreate: AddDownloadCreateHandler;
}

/**
 * What the create lifecycle and gate run on: either the parent's prepared
 * `createSubmit`, or one built from this window's own check through
 * `createDraft`. A draft's `input` stays null until it can be built; a null
 * input fails `snapshotPreparedInput`, so adding stays blocked (fails closed).
 */
interface CreateBinding {
  readonly input: CreateSubmitInput | null;
  readonly onCreate: AddDownloadCreateHandler;
}

/**
 * A successful link check together with the exact URL it was run for and the
 * handler that ran it. A check is honoured only while that same handler is
 * still the window's `onProbe`.
 *
 * `mediaFormatId` is the quality the user has selected for this very check
 * (media links only; null otherwise). It lives on the verification so it is
 * dropped with it: editing the URL, rechecking, or replacing the probe handler
 * always resets the selection, and a new check starts from the engine's first
 * offered format. Changing the quality replaces the verification object (same
 * `result`), so the click handler's ref sees the new selection synchronously.
 */
interface VerifiedProbe {
  readonly url: string;
  readonly handler: AddDownloadProbeHandler;
  readonly result: AddDownloadProbeSummary;
  readonly mediaFormatId: string | null;
}

/**
 * Why the create button is unavailable. Null means adding is allowed. Every
 * draft block is included, so a new one fails the typecheck until it has copy.
 */
type CreateBlock = CreateDraftBlock | 'urlMismatch' | 'destinationMismatch' | 'unreadable' | 'formatMismatch';

/**
 * The verified check, if it still describes what is on screen: it must be the
 * very result being displayed and must come from the current probe handler.
 */
function currentVerifiedProbe(
  verified: VerifiedProbe | null,
  probe: AddDownloadProbeState,
  onProbe: AddDownloadProbeHandler | undefined,
): VerifiedProbe | null {
  if (verified === null || onProbe === undefined || verified.handler !== onProbe) return null;
  if (probe.kind !== 'succeeded' || probe.result !== verified.result) return null;
  return verified;
}

// Bounds for the snapshot walk, so a deep, cyclic or huge DTO fails closed.
const SNAPSHOT_MAX_DEPTH = 8;
const SNAPSHOT_MAX_NODES = 4096;

/** Thrown inside the snapshot walk only; always caught and dropped. */
class SnapshotRejected extends Error {}

/**
 * Value of a plain data property. Accessors are rejected without being
 * invoked, as are missing properties (array holes).
 */
function readDataValue(descriptor: PropertyDescriptor | undefined): unknown {
  if (descriptor === undefined || 'get' in descriptor || 'set' in descriptor || !('value' in descriptor)) {
    throw new SnapshotRejected();
  }
  return descriptor.value;
}

/**
 * Deep, frozen copy of JSON-like data: strings, numbers, booleans, null,
 * undefined, plain arrays and plain objects (prototype `Object.prototype` or
 * null) with string keys and enumerable data properties only. Getters are
 * never called. Anything else (accessors, functions, symbols, bigints, class
 * instances, sparse arrays, extra array keys, too deep or too large) throws.
 */
function cloneDataOnly(value: unknown, depth: number, budget: { nodes: number }): unknown {
  if (value === null || value === undefined) return value;
  const kind = typeof value;
  if (kind === 'string' || kind === 'number' || kind === 'boolean') return value;
  if (kind !== 'object') throw new SnapshotRejected();

  budget.nodes += 1;
  if (depth >= SNAPSHOT_MAX_DEPTH || budget.nodes > SNAPSHOT_MAX_NODES) throw new SnapshotRejected();

  const source = value as object;
  const proto = Reflect.getPrototypeOf(source);
  const keys = Reflect.ownKeys(source);

  if (Array.isArray(source)) {
    if (proto !== Array.prototype) throw new SnapshotRejected();
    const length = readDataValue(Reflect.getOwnPropertyDescriptor(source, 'length'));
    if (
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > SNAPSHOT_MAX_NODES ||
      keys.length !== length + 1
    ) {
      throw new SnapshotRejected();
    }
    const out: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const item = readDataValue(Reflect.getOwnPropertyDescriptor(source, String(index)));
      out.push(cloneDataOnly(item, depth + 1, budget));
    }
    return Object.freeze(out);
  }

  if (proto !== Object.prototype && proto !== null) throw new SnapshotRejected();
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key !== 'string') throw new SnapshotRejected();
    const descriptor = Reflect.getOwnPropertyDescriptor(source, key);
    const item = readDataValue(descriptor);
    if (descriptor?.enumerable !== true) throw new SnapshotRejected();
    // defineProperty, not assignment, so a "__proto__" key stays an own field.
    Object.defineProperty(out, key, {
      value: cloneDataOnly(item, depth + 1, budget),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(out);
}

/**
 * Window-owned copy of the parent's prepared `input`, read exactly once. Both
 * `createSubmit.input` and every nested field must be plain data properties;
 * any accessor, unsupported value or thrown trap yields null, which keeps the
 * create button disabled with the fixed `unreadable` reason. The thrown value
 * is dropped (it could carry the URL). The copy is deep-frozen, so nothing can
 * change between the gate check and the submit.
 */
function snapshotPreparedInput(createSubmit: CreateBinding): CreateSubmitInput | null {
  try {
    const input = readDataValue(Reflect.getOwnPropertyDescriptor(createSubmit, 'input'));
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
    const copy = cloneDataOnly(input, 0, { nodes: 0 });
    return copy as CreateSubmitInput;
  } catch {
    return null;
  }
}

/**
 * Reads one string field of the parent's input. Anything that is not a string,
 * or a getter that throws, yields null so the gate fails closed. The thrown
 * value is dropped (it could carry the URL).
 */
function readPreparedString(input: CreateSubmitInput, key: 'url' | 'saveDir' | 'fileName'): string | null {
  try {
    const value: unknown = input[key];
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Single create gate shared by the button state and the click handler.
 * All comparisons are strict `===` on the raw strings: nothing is trimmed,
 * case-folded, decoded or path-normalized.
 */
function findCreateBlock(
  validation: ReturnType<typeof validateAddDownloadUrl>,
  prepared: CreateSubmitInput,
  probeAvailable: boolean,
  verified: VerifiedProbe | null,
): CreateBlock | null {
  if (!validation.ok) return 'needsUrl';
  const preparedUrl = readPreparedString(prepared, 'url');
  if (preparedUrl === null || validation.url !== preparedUrl) return 'urlMismatch';
  if (!probeAvailable) return 'probeUnavailable';
  if (verified === null || verified.url !== validation.url) return 'needsProbe';
  const preparedSaveDir = readPreparedString(prepared, 'saveDir');
  const preparedFileName = readPreparedString(prepared, 'fileName');
  if (
    preparedSaveDir === null ||
    preparedFileName === null ||
    preparedSaveDir === '' ||
    preparedFileName === '' ||
    verified.result.suggestedSaveDir !== preparedSaveDir ||
    verified.result.suggestedFileName !== preparedFileName
  ) {
    return 'destinationMismatch';
  }
  // Media quality (Milestone B). Self-contained on purpose: no imported
  // helper, so the gate stays one unit with the click handler.
  let preparedFormatId: unknown;
  try {
    preparedFormatId = prepared.mediaFormatId;
  } catch {
    return 'unreadable';
  }
  const media = verified.result.media;
  if (media === undefined) {
    // Ordinary link: the prepared input must not name a format.
    return preparedFormatId === undefined || preparedFormatId === null ? null : 'formatMismatch';
  }
  const selected = verified.mediaFormatId;
  if (typeof selected !== 'string' || !media.formats.some((format) => format.formatId === selected)) {
    return 'needsFormat';
  }
  // Exactly the quality selected on screen now, never an earlier one.
  if (preparedFormatId !== selected) return 'formatMismatch';
  return null;
}

interface CreateControllerEntry {
  readonly handler: AddDownloadCreateHandler;
  readonly controller: CreateSubmitController;
}

/**
 * Building a controller calls nothing (see create-submit-model). `handler` is
 * only the callback present when the dialog's controller was built; every
 * click passes the current callback explicitly, so it is never called stale.
 */
function buildCreateEntry(handler: AddDownloadCreateHandler | undefined): CreateControllerEntry | null {
  return handler === undefined ? null : { handler, controller: createSubmitController(handler) };
}

const NO_CREATE_STATE: CreateSubmitState = Object.freeze({ phase: 'idle' });
const noopUnsubscribe = (): void => {};

// ---------------------------------------------------------------------------
// Styles
//
// shell.css has no form-control rules and UI-03 may not edit it, so the few
// extra rules are inline and built only from the existing design tokens.
// Buttons reuse `.toolbar__button` for hover/pressed/disabled behaviour.
// ---------------------------------------------------------------------------

const surfaceStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 16,
  maxWidth: 640,
  padding: '20px 24px',
  border: '1px solid var(--stroke-surface)',
  borderRadius: 'var(--radius-surface)',
  background: 'var(--bg-surface)',
  boxShadow: 'var(--shadow-surface)',
};

const titleStyle: CSSProperties = {
  fontSize: 'var(--font-size-subtitle)',
  fontWeight: 600,
  lineHeight: 1.4,
};

const formStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 12 };

const fieldStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 4 };

const labelStyle: CSSProperties = { fontWeight: 600 };

const inputStyle: CSSProperties = {
  minHeight: 32,
  padding: '0 10px',
  border: '1px solid var(--stroke-control)',
  borderRadius: 'var(--radius-control)',
  background: 'var(--bg-surface-alt)',
  color: 'var(--text-primary)',
  font: 'inherit',
};

const invalidInputStyle: CSSProperties = {
  ...inputStyle,
  borderColor: 'var(--status-caution)',
};

const captionStyle: CSSProperties = {
  fontSize: 'var(--font-size-caption)',
  color: 'var(--text-secondary)',
};

const errorStyle: CSSProperties = {
  fontSize: 'var(--font-size-caption)',
  color: 'var(--status-caution)',
  fontWeight: 600,
};

const noticeStyle: CSSProperties = {
  padding: '8px 12px',
  borderRadius: 'var(--radius-control)',
  border: '1px solid var(--stroke-control)',
  background: 'var(--status-caution-bg)',
  fontSize: 'var(--font-size-caption)',
};

const actionsStyle: CSSProperties = { display: 'flex', flexWrap: 'wrap', gap: 8 };

const buttonStyle: CSSProperties = { borderColor: 'var(--stroke-control)' };

const resultStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  paddingTop: 12,
  borderTop: '1px solid var(--stroke-surface)',
};

const resultHeadingStyle: CSSProperties = { fontSize: 'var(--font-size-body)', fontWeight: 600 };

const listStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'max-content minmax(0, 1fr)',
  columnGap: 16,
  rowGap: 4,
  margin: 0,
};

const termStyle: CSSProperties = { color: 'var(--text-secondary)' };

const valueStyle: CSSProperties = { margin: 0, overflowWrap: 'anywhere' };

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/** What a browser hand-off was declared as (display only). */
export type AddDownloadSourceKind = 'download' | 'media_stream' | 'social_video';

/**
 * Display-only facts about a browser hand-off, already validated by the
 * hand-off client. None of them is sent anywhere: the request is still built
 * only from the URL field and the link check.
 */
export interface AddDownloadSourceInfo {
  readonly kind: AddDownloadSourceKind;
  readonly pageHost: string | null;
  readonly pageTitle: string | null;
  readonly suggestedFileName: string | null;
  readonly mimeType: string | null;
  readonly fileSize: number | null;
  /** QA-02: the desktop holds the browser's sign-in for this exact link. */
  readonly browserSession?: boolean | undefined;
}

export interface AddDownloadWindowProps {
  /**
   * Link check supplied by the parent (for example a future IPC adapter).
   * When absent, the window says that link checking is not connected and the
   * check button stays disabled. Nothing here calls IPC or the network.
   */
  readonly onProbe?: AddDownloadProbeHandler | undefined;
  /** Optional dismiss handler. No Cancel button is rendered without it. */
  readonly onCancel?: (() => void) | undefined;
  /**
   * Optional create integration (MVP-UI04B). When absent, adding stays
   * unavailable (the default) and no create button is rendered. When present,
   * the create button is enabled only while the validated URL in the field
   * equals `createSubmit.input.url` exactly, a link check for that exact URL
   * has succeeded, the folder and file name shown from it equal
   * `createSubmit.input.saveDir` / `fileName` exactly, and the controller can
   * submit. Otherwise a visible reason is shown next to the disabled button.
   */
  readonly createSubmit?: AddDownloadCreateSubmit | undefined;
  /**
   * Optional create-from-check source (the shipping app passes the download
   * client's draft binding). Used only when `createSubmit` is absent. The
   * window then builds the request itself from the URL the user typed, the
   * check that succeeded for it, an explicit "start now" / "add to queue"
   * choice and a visible connection count (see create-draft-model). For a
   * media link (Milestone B) the connection count is replaced by a quality
   * selector listing exactly the formats the check offered (video or
   * audio-only such as MP3); the selected id is sent as `mediaFormatId`. The
   * result goes through the same gate and single-flight controller as a
   * prepared `createSubmit`.
   */
  readonly createDraft?: CreateDraftSource | undefined;
  /**
   * Browser hand-off: the URL the field starts with. Read once, when the
   * window mounts (the parent remounts it per hand-off); the user can still
   * edit it, and the usual check → add gate applies unchanged.
   */
  readonly initialUrl?: string | undefined;
  /** Browser hand-off details shown above the form (display only). */
  readonly source?: AddDownloadSourceInfo | undefined;
}

/**
 * Presentational Add Download form (UI-03, optional create from UI-04B).
 *
 * - The URL lives in component state only: never persisted, never logged,
 *   never echoed in error or status text.
 * - A validated URL is passed to `onProbe` exactly as typed (trimmed only),
 *   so signed query strings survive untouched.
 * - Adding is off unless the parent supplies `createSubmit`. The window never
 *   builds a create request itself; it forwards the parent's input unchanged
 *   through the single-flight submit controller.
 * - "Added" means only that the backend accepted the request. The window never
 *   claims a file is complete and shows no progress UI.
 *
 * Must be rendered inside `<I18nProvider>`.
 */
export function AddDownloadWindow({
  onProbe,
  onCancel,
  createSubmit: preparedSubmit,
  createDraft,
  initialUrl,
  source,
}: AddDownloadWindowProps) {
  const { locale } = useI18n();
  const copy = COPY[locale];

  const headingId = useId();
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const notConnectedId = useId();
  const resultHeadingId = useId();
  const createReasonId = useId();
  const startChoiceId = useId();
  const connectionsId = useId();
  const qualityId = useId();
  const qualityHintId = useId();
  const sourceHeadingId = useId();

  const [input, setInput] = useState(() => initialUrl ?? '');
  const [showValidation, setShowValidation] = useState(false);
  const [probeState, setProbe] = useState<AddDownloadProbeState>(IDLE_PROBE_STATE);
  // Draft-only choices. No start choice is preselected, so `startImmediately`
  // always comes from the user. Null connections means "the engine default".
  const [startChoice, setStartChoice] = useState<CreateStartChoice | null>(null);
  const [connectionsChoice, setConnectionsChoice] = useState<number | null>(null);

  // The last successful check and the exact URL it ran for. Kept in state for
  // rendering and mirrored in a ref that is cleared synchronously, so the
  // create click handler never acts on a check that no longer applies.
  const [verifiedProbeState, setVerifiedProbeState] = useState<VerifiedProbe | null>(null);
  const verifiedProbeRef = useRef<VerifiedProbe | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  // Identifies the one probe whose outcome may still update the UI.
  const activeProbeRef = useRef<AbortController | null>(null);

  // The probe handler the current probe/verification state belongs to. Boxed
  // because useState/setState would treat a bare function as an initializer
  // or updater. When `onProbe` is replaced or removed, the displayed result
  // and its verification are dropped during this render ("adjust state during
  // render"), so the old result is never committed under the new handler and
  // switching back to the old handler cannot bring it back.
  const [probeOwner, setProbeOwner] = useState<{ readonly handler: AddDownloadProbeHandler | undefined }>(
    () => ({ handler: onProbe }),
  );
  let probe = probeState;
  let verifiedProbe = verifiedProbeState;
  if (probeOwner.handler !== onProbe) {
    setProbeOwner({ handler: onProbe });
    setProbe(IDLE_PROBE_STATE);
    setVerifiedProbeState(null);
    probe = IDLE_PROBE_STATE;
    verifiedProbe = null;
  }

  // Abort an in-flight probe when the window goes away.
  useEffect(
    () => () => {
      activeProbeRef.current?.abort();
      activeProbeRef.current = null;
      verifiedProbeRef.current = null;
    },
    [],
  );

  // When `onProbe` is replaced or removed (and on unmount), abort the request
  // started by the previous handler and clear the verification ref. Its
  // settle callbacks then see a different `activeProbeRef` and change
  // nothing. A layout effect runs in the same commit, before paint and before
  // any user event, so no click can see the old ref under the new handler.
  useLayoutEffect(
    () => () => {
      activeProbeRef.current?.abort();
      activeProbeRef.current = null;
      verifiedProbeRef.current = null;
    },
    [onProbe],
  );

  function setVerifiedProbe(next: VerifiedProbe | null): void {
    verifiedProbeRef.current = next;
    setVerifiedProbeState(next);
  }

  const validation = validateAddDownloadUrl(input);
  const visibleError: AddDownloadUrlError | null =
    showValidation && !validation.ok ? validation.error : null;
  const probeAvailable = onProbe !== undefined;
  const probing = probe.kind === 'probing';

  // The probe shown on screen must be the verified one, from the current probe
  // handler, so the folder and file name the user sees are exactly the values
  // compared against the DTO.
  const displayedVerifiedProbe = currentVerifiedProbe(verifiedProbe, probe, onProbe);
  // Media links only: the displayed check's offered formats and the selected
  // one (null when nothing offered is selected). Ordinary links have neither.
  const displayedMedia = displayedVerifiedProbe?.result.media;
  const selectedMediaFormat =
    displayedVerifiedProbe === null
      ? null
      : findMediaFormat(displayedVerifiedProbe.result, displayedVerifiedProbe.mediaFormatId);

  // Create-from-check: with no prepared `createSubmit`, a draft source builds
  // the request from this window's own state. Nothing here is guessed: the
  // URL is the validated field, file name / folder / category / engine come
  // from the engine's check of that exact URL (via `build`), and the start
  // choice is the user's. Until all of that is present the input is null and
  // `draft.block` says why.
  const draftMode = preparedSubmit === undefined && createDraft !== undefined;
  const draftConnections =
    createDraft === undefined ? 1 : (connectionsChoice ?? initialConnections(createDraft));
  const draft: CreateDraftPreparation | null =
    !draftMode || createDraft === undefined
      ? null
      : prepareDraft(createDraft, {
          validation,
          probeAvailable,
          verified: displayedVerifiedProbe,
          choice: startChoice,
          maxConnections: draftConnections,
          mediaFormatId: displayedVerifiedProbe?.mediaFormatId ?? null,
        });
  const createSubmit: CreateBinding | undefined =
    preparedSubmit ??
    (draft === null || createDraft === undefined ? undefined : { input: draft.input, onCreate: createDraft.onCreate });

  // One submit controller for the whole time this dialog is mounted, kept in
  // state (not a memo) so an in-flight or accepted attempt is never forgotten
  // and re-submitted. It is built the first time a create handler appears
  // (lazily, or once via "adjust state during render"; building calls
  // nothing) and is then kept across `onCreate` being replaced, removed and
  // added again, so its single-flight / accepted lock is never reset by a
  // callback change. The current callback is passed per submit at click time
  // (see handleCreate), so a genuine retry after a failure uses the fresh
  // handler and no stale one is ever called. Without a handler the controller
  // is hidden (null) and adding stays inert.
  const createHandler = createSubmit?.onCreate;
  const [createEntry, setCreateEntry] = useState<CreateControllerEntry | null>(() =>
    buildCreateEntry(createHandler),
  );
  let activeCreateEntry = createEntry;
  if (createEntry === null && createHandler !== undefined) {
    activeCreateEntry = buildCreateEntry(createHandler);
    setCreateEntry(activeCreateEntry);
  }
  const createController = createHandler === undefined ? null : (activeCreateEntry?.controller ?? null);

  const subscribeCreate = useCallback(
    (listener: () => void): (() => void) =>
      createController === null ? noopUnsubscribe : createController.subscribe(listener),
    [createController],
  );
  const getCreateState = useCallback(
    (): CreateSubmitState => (createController === null ? NO_CREATE_STATE : createController.getState()),
    [createController],
  );
  const createState = useSyncExternalStore(subscribeCreate, getCreateState, getCreateState);

  const createAvailable = createSubmit !== undefined && createController !== null;
  // Exact matches against a safe copy of the parent's DTO: no trimming,
  // decoding or normalizing beyond what validation already did to the visible
  // field. This only drives the button; the click takes its own copy.
  const renderSnapshot = createSubmit === undefined ? null : snapshotPreparedInput(createSubmit);
  const createBlock: CreateBlock | null =
    createSubmit === undefined
      ? 'urlMismatch'
      : draft !== null && draft.block !== null
        ? draft.block
        : renderSnapshot === null
          ? 'unreadable'
          : findCreateBlock(validation, renderSnapshot, probeAvailable, displayedVerifiedProbe);
  const draftLocked = !canSubmit(createState);
  const createEnabled = createAvailable && createBlock === null && canSubmit(createState);
  const createReason =
    !createAvailable || !canSubmit(createState) || createBlock === null ? '' : copy.create[createBlock];

  function cancelActiveProbe(): void {
    activeProbeRef.current?.abort();
    activeProbeRef.current = null;
  }

  function handleChange(event: ChangeEvent<HTMLInputElement>): void {
    setInput(event.target.value);
    // Any earlier result describes a different URL now. The ref is cleared
    // synchronously so a click before the next render can't use it.
    cancelActiveProbe();
    setVerifiedProbe(null);
    setProbe(IDLE_PROBE_STATE);
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setShowValidation(true);
    // A recheck withdraws the previous verification until it succeeds again.
    setVerifiedProbe(null);

    if (!validation.ok) {
      inputRef.current?.focus();
      return;
    }
    if (onProbe === undefined || probing) {
      return;
    }

    cancelActiveProbe();
    const controller = new AbortController();
    activeProbeRef.current = controller;
    setProbe({ kind: 'probing' });

    const handler = onProbe;
    const url = validation.url;
    // Wrapping in a Promise turns a synchronous throw into a rejection.
    // A snapshot that throws (e.g. a missing result) goes to the failure path.
    new Promise<AddDownloadProbeSummary>((resolve) => {
      resolve(handler(url, controller.signal));
    })
      .then(snapshotProbeSummary)
      .then(
        (result) => {
          if (activeProbeRef.current !== controller) return;
          activeProbeRef.current = null;
          // Same sanitized snapshot object for both, so the rendered result is
          // exactly the verified one (see currentVerifiedProbe). The handler
          // that ran the check is kept so a replaced handler voids it. A media
          // check starts from the engine's first (best) offered format.
          setVerifiedProbe({ url, handler, result, mediaFormatId: initialMediaFormatId(result) });
          setProbe({ kind: 'succeeded', result });
        },
        () => {
          // The rejection reason is ignored on purpose: it may contain the URL.
          if (activeProbeRef.current !== controller) return;
          activeProbeRef.current = null;
          setProbe({ kind: 'failed' });
        },
      );
  }

  function handleFormatChange(event: ChangeEvent<HTMLSelectElement>): void {
    // Only an id the displayed check offered is kept (exact match); anything
    // else clears the selection, which blocks adding with `needsFormat`.
    // No quality change while a create is in flight or after it was accepted.
    if (createController !== null && !canSubmit(createController.getState())) return;
    const current = currentVerifiedProbe(verifiedProbeRef.current, probe, onProbe);
    if (current === null || current.result.media === undefined) return;
    const format = findMediaFormat(current.result, event.target.value);
    // Ref updated synchronously, so a click before the next render already
    // sees the new quality and refuses an input built for the old one.
    setVerifiedProbe({ ...current, mediaFormatId: format === null ? null : format.formatId });
  }

  function handleCreate(): void {
    // Authorize at click time, not from the render-time `createBlock`: the
    // button state may be one render old and the parent's object may have
    // changed since.
    if (createSubmit === undefined || createController === null || createHandler === undefined) return;
    if (!canSubmit(createController.getState())) return;
    // Read the parent's DTO exactly once. Accessors or anything that can't be
    // copied safely keep adding off; the original object is never passed on.
    const snapshot = snapshotPreparedInput(createSubmit);
    if (snapshot === null) return;
    // Fresh verification from the ref (cleared synchronously on edit/recheck),
    // still bound to the displayed result and the current probe handler.
    const verified = currentVerifiedProbe(verifiedProbeRef.current, probe, onProbe);
    if (findCreateBlock(validateAddDownloadUrl(input), snapshot, onProbe !== undefined, verified) !== null) {
      return;
    }
    // Only the checked, frozen snapshot is submitted, to the callback of the
    // render this click belongs to (never the one the controller was built
    // with). `submit` never rejects, and the mounted dialog's one controller
    // ignores duplicate clicks while submitting or accepted, whichever
    // callback is current.
    void createController.submit(snapshot, createHandler);
  }

  const createStatusText =
    createState.phase === 'submitting'
      ? copy.create.submitting
      : createState.phase === 'accepted'
        ? copy.create.accepted
        : createState.phase === 'failed'
          ? copy.create.failed
          : '';

  const statusText =
    probe.kind === 'probing'
      ? copy.probing
      : probe.kind === 'succeeded'
        ? copy.probeSucceeded
        : probe.kind === 'failed'
          ? copy.probeFailed
          : '';

  const describedBy = visibleError === null ? hintId : `${hintId} ${errorId}`;
  // Engine estimate for the selected quality, shown only when no exact size is known.
  const estimatedMediaSize =
    selectedMediaFormat === null ? null : formatByteSize(selectedMediaFormat.estimatedBytes, locale);

  return (
    <section aria-labelledby={headingId} style={surfaceStyle}>
      <h2 id={headingId} style={titleStyle}>
        {copy.title}
      </h2>

      {source !== undefined && (
        <section aria-labelledby={sourceHeadingId} style={resultStyle}>
          <h3 id={sourceHeadingId} style={resultHeadingStyle}>
            {copy.source.heading}
          </h3>
          <p style={captionStyle}>{copy.source.notice}</p>
          {source.browserSession === true && <p style={captionStyle}>{copy.source.session}</p>}
          <dl style={listStyle}>
            <dt style={termStyle}>{copy.source.kind}</dt>
            <dd style={valueStyle}>{copy.source.kinds[source.kind]}</dd>
            {source.pageHost !== null && (
              <>
                <dt style={termStyle}>{copy.source.site}</dt>
                <dd style={valueStyle} dir="ltr">
                  <bdi>{source.pageHost}</bdi>
                </dd>
              </>
            )}
            {source.pageTitle !== null && (
              <>
                <dt style={termStyle}>{copy.source.page}</dt>
                <dd style={valueStyle}>
                  <bdi>{source.pageTitle}</bdi>
                </dd>
              </>
            )}
            {source.suggestedFileName !== null && (
              <>
                <dt style={termStyle}>{copy.source.fileName}</dt>
                <dd style={valueStyle}>
                  <bdi>{source.suggestedFileName}</bdi>
                </dd>
              </>
            )}
            {source.mimeType !== null && (
              <>
                <dt style={termStyle}>{copy.source.type}</dt>
                <dd style={valueStyle} dir="ltr">
                  <bdi>{source.mimeType}</bdi>
                </dd>
              </>
            )}
            {source.fileSize !== null && formatByteSize(source.fileSize, locale) !== null && (
              <>
                <dt style={termStyle}>{copy.source.size}</dt>
                <dd style={valueStyle}>{formatByteSize(source.fileSize, locale)}</dd>
              </>
            )}
          </dl>
        </section>
      )}

      <form noValidate aria-labelledby={headingId} aria-busy={probing} onSubmit={handleSubmit} style={formStyle}>
        <div style={fieldStyle}>
          <label htmlFor={inputId} style={labelStyle}>
            {copy.urlLabel}
          </label>
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            inputMode="url"
            dir="ltr"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            aria-required={true}
            aria-invalid={visibleError !== null}
            aria-describedby={describedBy}
            value={input}
            onChange={handleChange}
            onBlur={() => {
              if (input.trim() !== '') setShowValidation(true);
            }}
            style={visibleError === null ? inputStyle : invalidInputStyle}
          />
          <p id={hintId} style={captionStyle}>
            {copy.urlHint}
          </p>
          {/* Always mounted so screen readers pick up text changes in the live region. */}
          <p id={errorId} aria-live="polite" aria-atomic="true" style={errorStyle}>
            {visibleError === null ? '' : copy.errors[visibleError]}
          </p>
        </div>

        {!probeAvailable && (
          <p id={notConnectedId} style={noticeStyle}>
            {copy.probeNotConnected}
          </p>
        )}

        <div style={actionsStyle}>
          <button
            type="submit"
            className="toolbar__button"
            style={buttonStyle}
            disabled={!probeAvailable || probing}
            aria-describedby={probeAvailable ? undefined : notConnectedId}
          >
            {copy.probe}
          </button>
          {onCancel !== undefined && (
            <button type="button" className="toolbar__button" style={buttonStyle} onClick={onCancel}>
              {copy.cancel}
            </button>
          )}
        </div>
      </form>

      {/* Outside the aria-busy form so "Checking link…" isn't held back while busy. */}
      <p role="status" aria-live="polite" style={captionStyle}>
        {statusText}
      </p>

      {probe.kind === 'succeeded' && (
        <section aria-labelledby={resultHeadingId} style={resultStyle}>
          <h3 id={resultHeadingId} style={resultHeadingStyle}>
            {copy.result.heading}
          </h3>
          <dl style={listStyle}>
            {displayedMedia !== undefined && displayedMedia.title !== null && (
              <>
                <dt style={termStyle}>{copy.result.title}</dt>
                <dd style={valueStyle}>
                  <bdi>{displayedMedia.title}</bdi>
                </dd>
              </>
            )}
            <dt style={termStyle}>{copy.result.fileName}</dt>
            <dd style={valueStyle}>
              {/* Media: the probe's stem plus the selected format's extension, as the engine publishes it. */}
              <bdi>
                {displayedMedia === undefined
                  ? probe.result.suggestedFileName
                  : displayedFileName(probe.result, selectedMediaFormat?.formatId)}
              </bdi>
            </dd>
            <dt style={termStyle}>{copy.result.saveDir}</dt>
            <dd style={valueStyle}>
              <bdi>{probe.result.suggestedSaveDir}</bdi>
            </dd>
            <dt style={termStyle}>{copy.result.size}</dt>
            <dd style={valueStyle}>
              {formatByteSize(probe.result.totalBytes, locale) ??
                (estimatedMediaSize === null ? copy.result.sizeUnknown : `${copy.result.approx} ${estimatedMediaSize}`)}
            </dd>
            <dt style={termStyle}>{copy.result.resumable}</dt>
            <dd style={valueStyle}>{probe.result.resumable ? copy.result.yes : copy.result.no}</dd>
          </dl>
          {displayedMedia !== undefined && (
            <div style={fieldStyle}>
              <label htmlFor={qualityId} style={labelStyle}>
                {copy.result.quality}
              </label>
              <select
                id={qualityId}
                value={selectedMediaFormat?.formatId ?? ''}
                aria-required={true}
                aria-invalid={selectedMediaFormat === null}
                aria-describedby={qualityHintId}
                disabled={draftLocked}
                onChange={handleFormatChange}
                style={selectedMediaFormat === null ? invalidInputStyle : inputStyle}
              >
                <option value="" disabled>
                  {copy.result.qualityPlaceholder}
                </option>
                {displayedMedia.formats.map((format) => (
                  <option key={format.formatId} value={format.formatId}>
                    {mediaFormatOptionLabel(format, copy, locale)}
                  </option>
                ))}
              </select>
              <p id={qualityHintId} style={captionStyle}>
                {copy.result.qualityHint}
              </p>
            </div>
          )}
          {!createAvailable && <p style={captionStyle}>{copy.result.addNotConnected}</p>}
        </section>
      )}

      {createAvailable && (
        <div style={fieldStyle}>
          {draftMode && createDraft !== undefined && (
            <div style={actionsStyle}>
              <div style={fieldStyle}>
                <label htmlFor={startChoiceId} style={labelStyle}>
                  {copy.draft.startLabel}
                </label>
                <select
                  id={startChoiceId}
                  value={startChoice ?? ''}
                  aria-required={true}
                  disabled={draftLocked}
                  onChange={(event) => setStartChoice(parseStartChoice(event.target.value))}
                  style={inputStyle}
                >
                  <option value="" disabled>
                    {copy.draft.startPlaceholder}
                  </option>
                  <option value="start">{copy.draft.startNow}</option>
                  <option value="queue">{copy.draft.addToQueue}</option>
                </select>
              </div>
              {/* Multipart only: media engines take no connection count (see the draft source). */}
              {displayedMedia === undefined && (
                <div style={fieldStyle}>
                  <label htmlFor={connectionsId} style={labelStyle}>
                    {copy.draft.connectionsLabel}
                  </label>
                  <select
                    id={connectionsId}
                    value={draftConnections}
                    disabled={draftLocked}
                    onChange={(event) => setConnectionsChoice(Number(event.target.value))}
                    style={inputStyle}
                  >
                    {connectionOptions(createDraft).map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
          )}
          <div style={actionsStyle}>
            <button
              type="button"
              className="toolbar__button"
              style={buttonStyle}
              disabled={!createEnabled}
              aria-describedby={createReason === '' ? undefined : createReasonId}
              onClick={handleCreate}
            >
              {copy.create.action}
            </button>
          </div>
          {createReason !== '' && (
            <p id={createReasonId} style={captionStyle}>
              {createReason}
            </p>
          )}
          {/* Always mounted while create is offered so text changes are announced. */}
          <p role="status" aria-live="polite" aria-atomic="true" style={captionStyle}>
            {createStatusText}
          </p>
        </div>
      )}
    </section>
  );
}

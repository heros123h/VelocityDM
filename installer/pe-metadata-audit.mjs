/**
 * VelocityDM Windows PE Binary Metadata, Execution-Level & Packer Hygiene Auditor.
 *
 * Pure zero-dependency Node ESM parser inspecting real PE32/PE32+ structures:
 * - Validates PE headers (MZ, PE\0\0, x86/x64/ARM64 machine type).
 * - Parses RT_VERSION (type 16) VS_VERSION_INFO (VS_FIXEDFILEINFO + StringFileInfo)
 *   and fails on missing or unexpected VersionInfo fields.
 * - Parses RT_MANIFEST (type 24) XML and fails if requestedExecutionLevel != asInvoker
 *   or if uiAccess == true or manifest is missing.
 * - Inspects all PE sections for packed sections (known packer section names such as
 *   UPX0/UPX1, raw UPX! signature, RWX writable+executable sections, zero-raw-size
 *   executable unpacker stubs, and high-entropy executable code sections).
 * - Computes SHA-256 checksums without making any unverified signing or AV claims.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const IMAGE_SCN_MEM_EXECUTE = 0x20000000;
export const IMAGE_SCN_MEM_WRITE = 0x80000000;
export const DEFAULT_EXEC_ENTROPY_THRESHOLD = 7.4;

export const PACKER_SECTION_NAMES = Object.freeze(
  new Set([
    'upx0',
    'upx1',
    'upx2',
    'upx!',
    '.upx',
    '.upx0',
    '.upx1',
    '.aspack',
    '.adata',
    '.nsp0',
    '.nsp1',
    '.nsp2',
    '.mpress1',
    '.mpress2',
    '.packed',
    '.petite',
    '.themida',
    '.vmp0',
    '.vmp1',
    '.vmp2',
    '.enigma1',
    '.enigma2',
    'mew',
    '.fsg',
    '.pecompact',
    'pec1',
    'pec2',
    '.rlpack',
    '.y0da',
    '.kkrunchy',
    '.boom',
    '.shrink',
  ]),
);

const KNOWN_MACHINES = Object.freeze({
  0x014c: 'x86',
  0x8664: 'x64',
  0xaa64: 'arm64',
});

const RT_VERSION = 16;
const RT_MANIFEST = 24;
const VS_FFI_SIGNATURE = 0xfeef04bd;

export function computeSha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function computeShannonEntropy(bytes) {
  if (!bytes || bytes.length === 0) {
    return 0;
  }
  const counts = new Uint32Array(256);
  for (let i = 0; i < bytes.length; i += 1) {
    counts[bytes[i]] += 1;
  }
  let entropy = 0;
  const len = bytes.length;
  for (let i = 0; i < 256; i += 1) {
    const c = counts[i];
    if (c === 0) {
      continue;
    }
    const p = c / len;
    entropy -= p * Math.log2(p);
  }
  return Number(entropy.toFixed(4));
}

function align4(offset) {
  return (offset + 3) & ~3;
}

function readUtf16Z(buf, start, end) {
  let pos = start;
  while (pos + 1 < end) {
    if (buf[pos] === 0 && buf[pos + 1] === 0) {
      return {
        text: buf.subarray(start, pos).toString('utf16le'),
        nextOffset: pos + 2,
      };
    }
    pos += 2;
  }
  return {
    text: buf.subarray(start, end).toString('utf16le'),
    nextOffset: end,
  };
}

/**
 * Parses a Windows RT_VERSION (VS_VERSION_INFO) resource blob.
 */
export function parseVersionInfoResource(bytes) {
  const result = {
    fixedFileVersion: null,
    fixedProductVersion: null,
    strings: {},
  };

  if (!bytes || bytes.length < 40) {
    return result;
  }

  const parseNode = (offset, limit) => {
    if (offset + 6 > limit) {
      return null;
    }
    const wLength = bytes.readUInt16LE(offset);
    const wValueLength = bytes.readUInt16LE(offset + 2);
    const wType = bytes.readUInt16LE(offset + 4);
    if (wLength < 6 || offset + wLength > limit) {
      return null;
    }
    const nodeEnd = offset + wLength;
    const { text: key, nextOffset } = readUtf16Z(bytes, offset + 6, nodeEnd);
    const valueOffset = align4(nextOffset);
    const valueByteLength = wType === 1 ? wValueLength * 2 : wValueLength;
    const valueEnd = Math.min(valueOffset + valueByteLength, nodeEnd);
    const valueBytes = bytes.subarray(valueOffset, valueEnd);
    const childrenOffset = align4(valueEnd);
    return {
      key,
      wType,
      wValueLength,
      valueBytes,
      childrenOffset,
      nodeEnd,
    };
  };

  const root = parseNode(0, bytes.length);
  if (!root || root.key !== 'VS_VERSION_INFO') {
    return result;
  }

  if (root.valueBytes.length >= 52 && root.valueBytes.readUInt32LE(0) === VS_FFI_SIGNATURE) {
    const fms = root.valueBytes.readUInt32LE(8);
    const fls = root.valueBytes.readUInt32LE(12);
    const pms = root.valueBytes.readUInt32LE(16);
    const pls = root.valueBytes.readUInt32LE(20);
    result.fixedFileVersion = `${(fms >>> 16) & 0xffff}.${fms & 0xffff}.${(fls >>> 16) & 0xffff}.${fls & 0xffff}`;
    result.fixedProductVersion = `${(pms >>> 16) & 0xffff}.${pms & 0xffff}.${(pls >>> 16) & 0xffff}.${pls & 0xffff}`;
  }

  let cursor = root.childrenOffset;
  while (cursor + 6 <= root.nodeEnd) {
    const child = parseNode(cursor, root.nodeEnd);
    if (!child) {
      break;
    }
    if (child.key === 'StringFileInfo') {
      let tableCursor = child.childrenOffset;
      while (tableCursor + 6 <= child.nodeEnd) {
        const table = parseNode(tableCursor, child.nodeEnd);
        if (!table) {
          break;
        }
        let strCursor = table.childrenOffset;
        while (strCursor + 6 <= table.nodeEnd) {
          const entry = parseNode(strCursor, table.nodeEnd);
          if (!entry) {
            break;
          }
          const rawVal = entry.valueBytes.toString('utf16le').replace(/\u0000+$/g, '');
          if (entry.key && !Object.prototype.hasOwnProperty.call(result.strings, entry.key)) {
            result.strings[entry.key] = rawVal;
          }
          const nextStr = align4(entry.nodeEnd);
          if (nextStr <= strCursor) {
            break;
          }
          strCursor = nextStr;
        }
        const nextTable = align4(table.nodeEnd);
        if (nextTable <= tableCursor) {
          break;
        }
        tableCursor = nextTable;
      }
    }
    const nextChild = align4(child.nodeEnd);
    if (nextChild <= cursor) {
      break;
    }
    cursor = nextChild;
  }

  return result;
}

/**
 * Extracts requestedExecutionLevel and uiAccess from embedded RT_MANIFEST XML.
 */
export function parseManifestExecutionLevel(manifestXml) {
  if (typeof manifestXml !== 'string' || manifestXml.trim().length === 0) {
    return {
      found: false,
      levels: [],
      uiAccessValues: [],
    };
  }

  const cleaned = manifestXml.replace(/^\uFEFF/, '').replace(/\u0000+$/g, '');
  const tagRegex = /<(?:[A-Za-z0-9_.-]+:)?requestedExecutionLevel\b([^>]*)\/?>/gi;
  const levels = [];
  const uiAccessValues = [];

  let match;
  while ((match = tagRegex.exec(cleaned)) !== null) {
    const attrs = match[1] ?? '';
    const levelMatch = /\blevel\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const uiMatch = /\buiAccess\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    const level = levelMatch ? (levelMatch[1] ?? levelMatch[2] ?? '').trim() : '';
    const uiAccess = uiMatch ? (uiMatch[1] ?? uiMatch[2] ?? '').trim() : '';
    levels.push(level);
    if (uiAccess.length > 0) {
      uiAccessValues.push(uiAccess);
    }
  }

  return {
    found: levels.length > 0,
    levels,
    uiAccessValues,
  };
}

/**
 * Parses a PE32 / PE32+ binary buffer into sections and RT_VERSION / RT_MANIFEST resources.
 */
export function parsePeBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) {
    throw new TypeError('parsePeBuffer expects a Node Buffer.');
  }
  if (buffer.length < 0x40 || buffer.readUInt16LE(0) !== 0x5a4d) {
    return { validPe: false, error: 'Missing MZ DOS header signature.' };
  }

  const peOffset = buffer.readUInt32LE(0x3c);
  if (peOffset + 24 > buffer.length || buffer.readUInt32LE(peOffset) !== 0x00004550) {
    return { validPe: false, error: 'Missing PE\\0\\0 signature.' };
  }

  const coffOffset = peOffset + 4;
  const machineCode = buffer.readUInt16LE(coffOffset);
  const numberOfSections = buffer.readUInt16LE(coffOffset + 2);
  const sizeOfOptionalHeader = buffer.readUInt16LE(coffOffset + 16);
  const optOffset = coffOffset + 20;

  if (optOffset + sizeOfOptionalHeader > buffer.length || sizeOfOptionalHeader < 96) {
    return { validPe: false, error: 'Truncated or invalid Optional Header.' };
  }

  const magic = buffer.readUInt16LE(optOffset);
  let dataDirOffset;
  let numDataDirs;
  if (magic === 0x010b) {
    numDataDirs = buffer.readUInt32LE(optOffset + 92);
    dataDirOffset = optOffset + 96;
  } else if (magic === 0x020b) {
    if (sizeOfOptionalHeader < 112) {
      return { validPe: false, error: 'Truncated PE32+ Optional Header.' };
    }
    numDataDirs = buffer.readUInt32LE(optOffset + 108);
    dataDirOffset = optOffset + 112;
  } else {
    return { validPe: false, error: `Unsupported PE Optional Header magic: 0x${magic.toString(16)}` };
  }

  const sectionTableOffset = optOffset + sizeOfOptionalHeader;
  if (sectionTableOffset + numberOfSections * 40 > buffer.length) {
    return { validPe: false, error: 'Truncated PE Section Table.' };
  }

  const sections = [];
  for (let i = 0; i < numberOfSections; i += 1) {
    const off = sectionTableOffset + i * 40;
    const rawName = buffer.subarray(off, off + 8).toString('ascii').replace(/\u0000+$/g, '').trim();
    const virtualSize = buffer.readUInt32LE(off + 8);
    const virtualAddress = buffer.readUInt32LE(off + 12);
    const sizeOfRawData = buffer.readUInt32LE(off + 16);
    const pointerToRawData = buffer.readUInt32LE(off + 20);
    const characteristics = buffer.readUInt32LE(off + 36);

    let entropy = 0;
    if (sizeOfRawData > 0 && pointerToRawData < buffer.length) {
      const sliceEnd = Math.min(pointerToRawData + sizeOfRawData, buffer.length);
      entropy = computeShannonEntropy(buffer.subarray(pointerToRawData, sliceEnd));
    }

    sections.push({
      name: rawName,
      virtualSize,
      virtualAddress,
      sizeOfRawData,
      pointerToRawData,
      characteristics,
      isExecutable: (characteristics & IMAGE_SCN_MEM_EXECUTE) !== 0,
      isWritable: (characteristics & IMAGE_SCN_MEM_WRITE) !== 0,
      entropy,
    });
  }

  const rvaToOffset = (rva) => {
    for (const sec of sections) {
      const span = Math.max(sec.virtualSize, sec.sizeOfRawData);
      if (rva >= sec.virtualAddress && rva < sec.virtualAddress + span) {
        const delta = rva - sec.virtualAddress;
        const fileOff = sec.pointerToRawData + delta;
        if (fileOff < buffer.length) {
          return fileOff;
        }
      }
    }
    return null;
  };

  let resourceDirRva = 0;
  let resourceDirSize = 0;
  let hasEmbeddedCertificateTable = false;

  if (numDataDirs > 2 && dataDirOffset + 3 * 8 <= optOffset + sizeOfOptionalHeader) {
    resourceDirRva = buffer.readUInt32LE(dataDirOffset + 2 * 8);
    resourceDirSize = buffer.readUInt32LE(dataDirOffset + 2 * 8 + 4);
  }
  if (numDataDirs > 4 && dataDirOffset + 5 * 8 <= optOffset + sizeOfOptionalHeader) {
    const secOff = buffer.readUInt32LE(dataDirOffset + 4 * 8);
    const secSize = buffer.readUInt32LE(dataDirOffset + 4 * 8 + 4);
    hasEmbeddedCertificateTable = secOff > 0 && secSize > 0 && secOff + secSize <= buffer.length;
  }

  const resourcesByType = {
    [RT_VERSION]: [],
    [RT_MANIFEST]: [],
  };

  if (resourceDirRva > 0 && resourceDirSize > 0) {
    const rsrcRootOffset = rvaToOffset(resourceDirRva);
    if (rsrcRootOffset !== null) {
      const walkResourceDir = (dirOffset, depth, rootTypeId) => {
        if (depth > 4 || dirOffset + 16 > buffer.length) {
          return;
        }
        const namedCount = buffer.readUInt16LE(dirOffset + 12);
        const idCount = buffer.readUInt16LE(dirOffset + 14);
        const total = namedCount + idCount;
        let entryOff = dirOffset + 16;

        for (let i = 0; i < total; i += 1) {
          if (entryOff + 8 > buffer.length) {
            break;
          }
          const nameOrId = buffer.readUInt32LE(entryOff);
          const dataOrSubdir = buffer.readUInt32LE(entryOff + 4);
          entryOff += 8;

          const isNamed = (nameOrId & 0x80000000) !== 0;
          const nextTypeId = depth === 0 ? (isNamed ? null : nameOrId) : rootTypeId;

          if (depth === 0 && nextTypeId !== RT_VERSION && nextTypeId !== RT_MANIFEST) {
            continue;
          }

          if ((dataOrSubdir & 0x80000000) !== 0) {
            const subOffset = rsrcRootOffset + (dataOrSubdir & 0x7fffffff);
            walkResourceDir(subOffset, depth + 1, nextTypeId);
          } else {
            const dataEntryOff = rsrcRootOffset + dataOrSubdir;
            if (dataEntryOff + 16 <= buffer.length) {
              const dataRva = buffer.readUInt32LE(dataEntryOff);
              const dataSize = buffer.readUInt32LE(dataEntryOff + 4);
              const fileOff = rvaToOffset(dataRva);
              if (fileOff !== null && dataSize > 0 && fileOff + dataSize <= buffer.length) {
                resourcesByType[nextTypeId].push(buffer.subarray(fileOff, fileOff + dataSize));
              }
            }
          }
        }
      };

      walkResourceDir(rsrcRootOffset, 0, null);
    }
  }

  const versionInfos = resourcesByType[RT_VERSION].map((b) => parseVersionInfoResource(b));
  const manifestXmls = resourcesByType[RT_MANIFEST].map((b) =>
    b.toString('utf8').replace(/^\uFEFF/, '').replace(/\u0000+$/g, ''),
  );

  // Scan headers + sections for UPX! signature magic
  const upxMagic = Buffer.from('UPX!', 'ascii');
  const hasUpxSignature = buffer.indexOf(upxMagic) !== -1;

  return {
    validPe: true,
    machineCode,
    machine: KNOWN_MACHINES[machineCode] ?? `0x${machineCode.toString(16)}`,
    isPe32Plus: magic === 0x020b,
    sections,
    versionInfos,
    manifestXmls,
    hasUpxSignature,
    hasEmbeddedCertificateTable,
  };
}

function versionMatchesExpected(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const normActual = actual.trim().replace(/,/g, '.').replace(/\s+/g, '');
  const normExpected = expected.trim().replace(/,/g, '.').replace(/\s+/g, '');
  if (normActual === normExpected) {
    return true;
  }
  if (normExpected.split('.').length === 3 && normActual === `${normExpected}.0`) {
    return true;
  }
  return false;
}

/**
 * Audits a PE binary buffer against VelocityDM Milestone D release hygiene gates.
 * Fails closed on:
 * - Invalid/non-PE binary
 * - Missing or unexpected VersionInfo
 * - Missing manifest or requestedExecutionLevel != asInvoker or uiAccess == true
 * - Any packed section (UPX/packer names, UPX! magic, RWX, zero-raw-exec, high-entropy code)
 */
export function auditPeBuffer(buffer, options = {}) {
  const {
    artifactName = 'unknown.exe',
    role = 'product',
    requireVersionInfo = true,
    requireAsInvoker = true,
    allowMissingManifest = false,
    expectedProductName = undefined,
    expectedFileDescription = undefined,
    expectedCopyrightContains = undefined,
    expectedVersion = undefined,
    expectedOriginalFilename = undefined,
    maxExecSectionEntropy = DEFAULT_EXEC_ENTROPY_THRESHOLD,
  } = options;

  const sha256 = computeSha256Hex(buffer);
  const sizeBytes = buffer.length;
  const failures = [];
  const warnings = [];

  const parsed = parsePeBuffer(buffer);
  if (!parsed.validPe) {
    failures.push(`Invalid PE binary (${artifactName}): ${parsed.error}`);
    return {
      artifactName,
      role,
      passed: false,
      sha256,
      sizeBytes,
      failures,
      warnings,
      pe: null,
    };
  }

  // 1. Packed section & UPX checks
  if (parsed.hasUpxSignature) {
    failures.push('Detected raw UPX! packer signature inside PE binary.');
  }
  for (const sec of parsed.sections) {
    const lowerName = sec.name.toLowerCase();
    if (PACKER_SECTION_NAMES.has(lowerName)) {
      failures.push(`Detected packed/protector PE section name "${sec.name}".`);
    }
    if (sec.isExecutable && sec.isWritable) {
      failures.push(`Detected writable+executable (RWX) PE section "${sec.name}" (characteristics=0x${sec.characteristics.toString(16)}).`);
    }
    if (sec.isExecutable && sec.sizeOfRawData === 0 && sec.virtualSize > 0) {
      failures.push(`Detected zero-raw-size executable PE section "${sec.name}" (unpacker stub indicator).`);
    }
    if (sec.isExecutable && sec.sizeOfRawData >= 512 && sec.entropy >= maxExecSectionEntropy) {
      failures.push(
        `Detected high-entropy executable PE section "${sec.name}" (entropy=${sec.entropy} >= ${maxExecSectionEntropy}).`,
      );
    }
  }

  // 2. Embedded RT_MANIFEST requestedExecutionLevel == asInvoker check
  let manifestAudit = {
    present: parsed.manifestXmls.length > 0,
    levels: [],
    uiAccessValues: [],
  };

  if (requireAsInvoker) {
    if (parsed.manifestXmls.length === 0) {
      if (allowMissingManifest) {
        warnings.push('No embedded RT_MANIFEST resource present on third-party sidecar (Windows defaults to asInvoker).');
      } else {
        failures.push('Missing embedded RT_MANIFEST resource; cannot verify requestedExecutionLevel=asInvoker.');
      }
    } else {
      const allLevels = [];
      const allUiAccess = [];
      for (const xml of parsed.manifestXmls) {
        const info = parseManifestExecutionLevel(xml);
        allLevels.push(...info.levels);
        allUiAccess.push(...info.uiAccessValues);
      }
      manifestAudit = {
        present: true,
        levels: allLevels,
        uiAccessValues: allUiAccess,
      };

      if (allLevels.length === 0) {
        failures.push('Embedded RT_MANIFEST is missing <requestedExecutionLevel>.');
      } else {
        for (const level of allLevels) {
          if (level !== 'asInvoker') {
            failures.push(`Unexpected requestedExecutionLevel="${level}" (required: "asInvoker").`);
          }
        }
      }
      for (const uiAccess of allUiAccess) {
        if (uiAccess.toLowerCase() === 'true') {
          failures.push('Forbidden manifest attribute uiAccess="true" (must be "false" or omitted).');
        }
      }
    }
  }

  // 3. Embedded RT_VERSION VersionInfo check
  const primaryVersionInfo = parsed.versionInfos[0] ?? null;
  if (requireVersionInfo) {
    if (!primaryVersionInfo) {
      failures.push('Missing embedded RT_VERSION (VersionInfo) resource.');
    } else {
      const s = primaryVersionInfo.strings ?? {};
      const requiredFields = [
        'ProductName',
        'FileDescription',
        'LegalCopyright',
        'FileVersion',
        'ProductVersion',
        'OriginalFilename',
      ];
      for (const field of requiredFields) {
        const val = typeof s[field] === 'string' ? s[field].trim() : '';
        if (val.length === 0) {
          failures.push(`Missing or empty VersionInfo field "${field}".`);
        }
      }

      if (primaryVersionInfo.fixedFileVersion === '0.0.0.0' || s.FileVersion?.trim() === '0.0.0.0') {
        failures.push('VersionInfo FileVersion cannot be 0.0.0.0.');
      }

      if (expectedProductName !== undefined && s.ProductName?.trim() !== expectedProductName) {
        failures.push(
          `Unexpected VersionInfo ProductName="${s.ProductName ?? ''}" (expected "${expectedProductName}").`,
        );
      }
      if (expectedFileDescription !== undefined && s.FileDescription?.trim() !== expectedFileDescription) {
        failures.push(
          `Unexpected VersionInfo FileDescription="${s.FileDescription ?? ''}" (expected "${expectedFileDescription}").`,
        );
      }
      if (
        expectedCopyrightContains !== undefined &&
        !(s.LegalCopyright ?? '').toLowerCase().includes(expectedCopyrightContains.toLowerCase())
      ) {
        failures.push(
          `Unexpected VersionInfo LegalCopyright="${s.LegalCopyright ?? ''}" (expected to contain "${expectedCopyrightContains}").`,
        );
      }
      if (expectedOriginalFilename !== undefined) {
        const actualOrig = (s.OriginalFilename ?? '').trim().toLowerCase();
        if (actualOrig !== expectedOriginalFilename.trim().toLowerCase()) {
          failures.push(
            `Unexpected VersionInfo OriginalFilename="${s.OriginalFilename ?? ''}" (expected "${expectedOriginalFilename}").`,
          );
        }
      }
      if (expectedVersion !== undefined) {
        const fileVerOk =
          versionMatchesExpected(s.FileVersion, expectedVersion) ||
          versionMatchesExpected(primaryVersionInfo.fixedFileVersion, expectedVersion);
        const prodVerOk =
          versionMatchesExpected(s.ProductVersion, expectedVersion) ||
          versionMatchesExpected(primaryVersionInfo.fixedProductVersion, expectedVersion);
        if (!fileVerOk) {
          failures.push(
            `Unexpected VersionInfo FileVersion="${s.FileVersion ?? ''}" (fixed=${primaryVersionInfo.fixedFileVersion ?? 'none'}, expected "${expectedVersion}").`,
          );
        }
        if (!prodVerOk) {
          failures.push(
            `Unexpected VersionInfo ProductVersion="${s.ProductVersion ?? ''}" (fixed=${primaryVersionInfo.fixedProductVersion ?? 'none'}, expected "${expectedVersion}").`,
          );
        }
      }
    }
  }

  return {
    artifactName,
    role,
    passed: failures.length === 0,
    sha256,
    sizeBytes,
    machine: parsed.machine,
    hasEmbeddedCertificateTable: parsed.hasEmbeddedCertificateTable,
    signingClaim: 'unverified_by_pe_parser_use_windows_authenticode',
    manifest: manifestAudit,
    versionInfo: primaryVersionInfo,
    sections: parsed.sections.map((sec) => ({
      name: sec.name,
      virtualSize: sec.virtualSize,
      sizeOfRawData: sec.sizeOfRawData,
      isExecutable: sec.isExecutable,
      isWritable: sec.isWritable,
      entropy: sec.entropy,
    })),
    failures,
    warnings,
  };
}

export function auditPeFile(filePath, options = {}) {
  const buffer = fs.readFileSync(filePath);
  const result = auditPeBuffer(buffer, {
    artifactName: path.basename(filePath),
    ...options,
  });
  return {
    ...result,
    filePath: path.resolve(filePath),
  };
}

export function formatSha256Sums(entries) {
  return `${entries.map((entry) => `${entry.sha256} *${entry.artifactName}`).join('\n')}\n`;
}

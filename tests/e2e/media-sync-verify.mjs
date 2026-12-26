/**
 * VelocityDM v1.0 Integrated Product Runtime Acceptance — QA-03 Media Verification
 * (FFprobe A/V Stream Inspection + Synchronized Flash & Test-Tone A/V Sync Analyzer).
 *
 * Pure zero-dependency Node ESM module:
 * - Parses FFprobe JSON output and asserts 1080p MP4 (video + audio) and MP3 (audio-only)
 *   stream structure, codecs, resolution, and duration consistency.
 * - Extracts flash-frame onset timestamps from FFmpeg `signalstats` luma (YAVG) series.
 * - Extracts test-tone onset timestamps from decoded 16-bit signed LE mono PCM via
 *   short-window RMS burst detection.
 * - Pairs flash and tone markers and enforces strict A/V sync drift tolerance (ms).
 *   Never passes when zero markers are detected.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_MAX_AV_SYNC_DRIFT_MS = 80;
export const DEFAULT_DURATION_TOLERANCE_SEC = 2.0;

function runBinaryCapture(exePath, args, { maxBuffer = 64 * 1024 * 1024, encoding = 'utf8', timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      exePath,
      args,
      {
        encoding,
        maxBuffer,
        timeout: timeoutMs,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const stderrText = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '');
          reject(new Error(`${path.basename(exePath)} failed (${err.message}): ${stderrText.slice(0, 600)}`));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

/**
 * Parses FFprobe JSON output into normalized container, video, and audio stream metadata.
 */
export function parseFfprobeJson(rawInput) {
  const data = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
  if (!data || typeof data !== 'object') {
    throw new Error('FFprobe output must be a JSON object.');
  }

  const streams = Array.isArray(data.streams) ? data.streams : [];
  const format = data.format && typeof data.format === 'object' ? data.format : {};

  const videoStreams = streams
    .filter((s) => s.codec_type === 'video' && s?.disposition?.attached_pic !== 1)
    .map((s) => ({
      index: s.index,
      codecName: String(s.codec_name ?? '').toLowerCase(),
      width: Number(s.width ?? 0),
      height: Number(s.height ?? 0),
      pixFmt: s.pix_fmt ?? null,
      avgFrameRate: s.avg_frame_rate ?? null,
      durationSec: Number.isFinite(Number(s.duration)) ? Number(s.duration) : null,
    }));

  const audioStreams = streams
    .filter((s) => s.codec_type === 'audio')
    .map((s) => ({
      index: s.index,
      codecName: String(s.codec_name ?? '').toLowerCase(),
      sampleRate: Number(s.sample_rate ?? 0),
      channels: Number(s.channels ?? 0),
      bitRate: Number.isFinite(Number(s.bit_rate)) ? Number(s.bit_rate) : null,
      durationSec: Number.isFinite(Number(s.duration)) ? Number(s.duration) : null,
    }));

  const formatNames = String(format.format_name ?? '')
    .toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const durationSec = Number.isFinite(Number(format.duration))
    ? Number(format.duration)
    : videoStreams[0]?.durationSec ?? audioStreams[0]?.durationSec ?? null;

  const sizeBytes = Number.isFinite(Number(format.size)) ? Number(format.size) : null;

  return {
    formatNames,
    durationSec,
    sizeBytes,
    videoStreams,
    audioStreams,
  };
}

/**
 * Evaluates FFprobe outputs for both QA-03 required actions: 1080p MP4 and MP3.
 */
export function evaluateQa03FfprobeOutputs({
  mp4Probe,
  mp3Probe,
  expectedHeight = 1080,
  durationToleranceSec = DEFAULT_DURATION_TOLERANCE_SEC,
}) {
  const failures = [];

  if (!mp4Probe) {
    failures.push('Missing FFprobe metadata for 1080p MP4 output.');
  } else {
    const isMp4Container =
      mp4Probe.formatNames.includes('mp4') ||
      mp4Probe.formatNames.includes('mov') ||
      mp4Probe.formatNames.includes('m4a');
    if (!isMp4Container) {
      failures.push(`1080p MP4 output has unexpected container format: [${mp4Probe.formatNames.join(', ')}].`);
    }
    if (mp4Probe.videoStreams.length === 0) {
      failures.push('1080p MP4 output has zero video streams.');
    } else {
      const v = mp4Probe.videoStreams[0];
      if (v.height !== expectedHeight) {
        failures.push(`1080p MP4 video height is ${v.height} (width=${v.width}), expected height ${expectedHeight}.`);
      }
      if (v.width <= 0) {
        failures.push(`1080p MP4 video width is invalid (${v.width}).`);
      }
      if (!v.codecName) {
        failures.push('1080p MP4 video stream is missing codec_name.');
      }
    }
    if (mp4Probe.audioStreams.length === 0) {
      failures.push('1080p MP4 output is missing an audio stream (both A/V streams required).');
    } else {
      const a = mp4Probe.audioStreams[0];
      if (a.sampleRate <= 0 || a.channels <= 0) {
        failures.push(`1080p MP4 audio stream has invalid parameters (sampleRate=${a.sampleRate}, channels=${a.channels}).`);
      }
    }
    if (mp4Probe.durationSec === null || mp4Probe.durationSec <= 0) {
      failures.push(`1080p MP4 output has invalid duration (${mp4Probe.durationSec}).`);
    }
  }

  if (!mp3Probe) {
    failures.push('Missing FFprobe metadata for MP3 output.');
  } else {
    if (mp3Probe.videoStreams.length > 0) {
      failures.push(`MP3 audio-only output unexpectedly contains ${mp3Probe.videoStreams.length} non-artwork video stream(s).`);
    }
    if (mp3Probe.audioStreams.length === 0) {
      failures.push('MP3 output has zero audio streams.');
    } else {
      const a = mp3Probe.audioStreams[0];
      if (a.codecName !== 'mp3') {
        failures.push(`MP3 output audio codec is "${a.codecName}", expected "mp3".`);
      }
      if (a.sampleRate <= 0 || a.channels <= 0) {
        failures.push(`MP3 audio stream has invalid parameters (sampleRate=${a.sampleRate}, channels=${a.channels}).`);
      }
    }
    if (mp3Probe.durationSec === null || mp3Probe.durationSec <= 0) {
      failures.push(`MP3 output has invalid duration (${mp3Probe.durationSec}).`);
    }
  }

  if (
    mp4Probe?.durationSec > 0 &&
    mp3Probe?.durationSec > 0 &&
    Math.abs(mp4Probe.durationSec - mp3Probe.durationSec) > durationToleranceSec
  ) {
    failures.push(
      `MP4 duration (${mp4Probe.durationSec.toFixed(2)}s) and MP3 duration (${mp3Probe.durationSec.toFixed(2)}s) differ by more than ${durationToleranceSec}s.`,
    );
  }

  return {
    passed: failures.length === 0,
    mp4: mp4Probe ?? null,
    mp3: mp3Probe ?? null,
    failures,
  };
}

/**
 * Parses FFmpeg `-vf signalstats,metadata=mode=print:file=-` output into
 * `[{ ptsSec, yavg }]` frame entries.
 */
export function parseSignalstatsMetadataOutput(text) {
  const frames = [];
  if (typeof text !== 'string' || text.length === 0) {
    return frames;
  }

  let currentPts = null;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const frameMatch = /^frame:\s*\d+\s+pts:\s*-?\d+\s+pts_time:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(line.trim());
    if (frameMatch) {
      currentPts = Number(frameMatch[1]);
      continue;
    }
    const yavgMatch = /^lavfi\.signalstats\.YAVG\s*=\s*([0-9]+(?:\.[0-9]+)?)/i.exec(line.trim());
    if (yavgMatch && currentPts !== null && Number.isFinite(currentPts)) {
      frames.push({
        ptsSec: currentPts,
        yavg: Number(yavgMatch[1]),
      });
      currentPts = null;
    }
  }

  return frames;
}

function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Detects video flash marker onset timestamps (in milliseconds) from per-frame
 * luma (`YAVG`) values.
 */
export function detectFlashOnsetsFromLumaSeries(frames, options = {}) {
  const {
    minDeltaAboveBaseline = 45,
    refractoryMs = 400,
  } = options;

  if (!Array.isArray(frames) || frames.length === 0) {
    return { baselineYavg: 0, thresholdYavg: 0, onsetMs: [] };
  }

  const baselineYavg = computeMedian(frames.map((f) => f.yavg));
  const thresholdYavg = baselineYavg + minDeltaAboveBaseline;

  const onsetMs = [];
  let inFlash = false;
  let lastOnsetMs = -Infinity;

  for (const frame of frames) {
    const timeMs = Math.round(frame.ptsSec * 1000);
    const isBright = frame.yavg >= thresholdYavg;
    if (isBright && !inFlash) {
      if (timeMs - lastOnsetMs >= refractoryMs) {
        onsetMs.push(timeMs);
        lastOnsetMs = timeMs;
      }
      inFlash = true;
    } else if (!isBright) {
      inFlash = false;
    }
  }

  return {
    baselineYavg: Number(baselineYavg.toFixed(2)),
    thresholdYavg: Number(thresholdYavg.toFixed(2)),
    onsetMs,
  };
}

/**
 * Detects audio test-tone burst onset timestamps (in milliseconds) from mono
 * 16-bit signed little-endian PCM samples via short-window RMS energy detection.
 */
export function detectToneOnsetsFromPcmS16Le(pcmBuffer, sampleRate = 48_000, options = {}) {
  const {
    windowMs = 10,
    hopMs = 5,
    minRmsFloor = 0.05,
    baselineMultiplier = 4.0,
    refractoryMs = 400,
  } = options;

  if (!Buffer.isBuffer(pcmBuffer) || pcmBuffer.length < 4 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return { baselineRms: 0, thresholdRms: 0, onsetMs: [] };
  }

  const totalSamples = Math.floor(pcmBuffer.length / 2);
  const windowSamples = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const hopSamples = Math.max(1, Math.round((sampleRate * hopMs) / 1000));

  const windows = [];
  for (let start = 0; start + windowSamples <= totalSamples; start += hopSamples) {
    let sumSq = 0;
    for (let i = 0; i < windowSamples; i += 1) {
      const sample = pcmBuffer.readInt16LE((start + i) * 2) / 32768;
      sumSq += sample * sample;
    }
    const rms = Math.sqrt(sumSq / windowSamples);
    const timeMs = Math.round((start / sampleRate) * 1000);
    windows.push({ timeMs, rms });
  }

  if (windows.length === 0) {
    return { baselineRms: 0, thresholdRms: 0, onsetMs: [] };
  }

  const baselineRms = computeMedian(windows.map((w) => w.rms));
  const thresholdRms = Math.max(minRmsFloor, baselineRms * baselineMultiplier);

  const onsetMs = [];
  let inTone = false;
  let lastOnsetMs = -Infinity;

  for (const w of windows) {
    const active = w.rms >= thresholdRms;
    if (active && !inTone) {
      if (w.timeMs - lastOnsetMs >= refractoryMs) {
        onsetMs.push(w.timeMs);
        lastOnsetMs = w.timeMs;
      }
      inTone = true;
    } else if (!active && w.rms < thresholdRms * 0.6) {
      inTone = false;
    }
  }

  return {
    baselineRms: Number(baselineRms.toFixed(5)),
    thresholdRms: Number(thresholdRms.toFixed(5)),
    onsetMs,
  };
}

/**
 * Compares video flash marker onset timestamps against audio test-tone onset
 * timestamps and asserts strict synchronization within `maxSyncDriftMs`.
 *
 * Fail-closed: NEVER passes if zero flash markers, zero tone markers, or fewer
 * than `minMatchedPairs` matched markers are detected.
 */
export function compareAvSyncMarkers(flashOnsetMs, toneOnsetMs, options = {}) {
  const {
    maxSyncDriftMs = DEFAULT_MAX_AV_SYNC_DRIFT_MS,
    maxPairingWindowMs = 500,
    minMatchedPairs = 1,
  } = options;

  const failures = [];
  const flashes = Array.isArray(flashOnsetMs) ? flashOnsetMs : [];
  const tones = Array.isArray(toneOnsetMs) ? toneOnsetMs : [];

  if (flashes.length === 0) {
    failures.push('Zero video flash test markers detected in MP4 video stream.');
  }
  if (tones.length === 0) {
    failures.push('Zero audio test-tone markers detected in audio stream.');
  }

  const pairs = [];
  const usedToneIndices = new Set();

  for (const flashMs of flashes) {
    let bestIdx = -1;
    let bestAbs = Infinity;
    for (let j = 0; j < tones.length; j += 1) {
      if (usedToneIndices.has(j)) continue;
      const absDiff = Math.abs(tones[j] - flashMs);
      if (absDiff < bestAbs) {
        bestAbs = absDiff;
        bestIdx = j;
      }
    }
    if (bestIdx >= 0 && bestAbs <= maxPairingWindowMs) {
      usedToneIndices.add(bestIdx);
      pairs.push({
        flashMs,
        toneMs: tones[bestIdx],
        deltaMs: tones[bestIdx] - flashMs,
        absDriftMs: bestAbs,
      });
    }
  }

  if (pairs.length < minMatchedPairs) {
    failures.push(
      `Only ${pairs.length} flash/tone marker pair(s) matched within ${maxPairingWindowMs} ms (required >= ${minMatchedPairs}).`,
    );
  }

  const maxAbsSyncDriftMs = pairs.length > 0 ? Math.max(...pairs.map((p) => p.absDriftMs)) : null;
  const meanAbsSyncDriftMs =
    pairs.length > 0
      ? Number((pairs.reduce((acc, p) => acc + p.absDriftMs, 0) / pairs.length).toFixed(2))
      : null;

  if (maxAbsSyncDriftMs !== null && maxAbsSyncDriftMs > maxSyncDriftMs) {
    failures.push(
      `A/V test-marker sync drift exceeded limit: maxAbsSyncDriftMs=${maxAbsSyncDriftMs} ms > ${maxSyncDriftMs} ms.`,
    );
  }

  return {
    passed: failures.length === 0,
    flashCount: flashes.length,
    toneCount: tones.length,
    matchedPairCount: pairs.length,
    pairs,
    maxAbsSyncDriftMs,
    meanAbsSyncDriftMs,
    maxSyncDriftMs,
    failures,
  };
}

export async function runFfprobeOnFile(ffprobeExe, filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Media file not found for FFprobe: ${filePath}`);
  }
  const { stdout } = await runBinaryCapture(ffprobeExe, [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  return parseFfprobeJson(stdout);
}

/**
 * Runs real FFmpeg decoding on the produced 1080p MP4 and MP3 files to extract
 * flash-frame luma peaks and PCM tone bursts and verify A/V sync.
 */
export async function analyzeMediaSyncWithFfmpeg({
  ffmpegExe,
  mp4Path,
  mp3Path,
  maxSyncDriftMs = DEFAULT_MAX_AV_SYNC_DRIFT_MS,
  sampleRate = 48_000,
}) {
  // 1. Extract per-frame luma YAVG from MP4 video
  const { stdout: lumaStdout } = await runBinaryCapture(ffmpegExe, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    mp4Path,
    '-vf',
    'signalstats,metadata=mode=print:file=-',
    '-an',
    '-f',
    'null',
    '-',
  ]);
  const lumaFrames = parseSignalstatsMetadataOutput(lumaStdout);
  const flashAnalysis = detectFlashOnsetsFromLumaSeries(lumaFrames);

  // 2. Decode MP4 audio track to mono 16-bit LE PCM
  const { stdout: mp4Pcm } = await runBinaryCapture(
    ffmpegExe,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      mp4Path,
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(sampleRate),
      '-f',
      's16le',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 128 * 1024 * 1024 },
  );
  const mp4ToneAnalysis = detectToneOnsetsFromPcmS16Le(mp4Pcm, sampleRate);
  const mp4AvSync = compareAvSyncMarkers(flashAnalysis.onsetMs, mp4ToneAnalysis.onsetMs, {
    maxSyncDriftMs,
  });

  // 3. Decode MP3 audio to mono 16-bit LE PCM and compare against MP4 flash markers
  const { stdout: mp3Pcm } = await runBinaryCapture(
    ffmpegExe,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      mp3Path,
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(sampleRate),
      '-f',
      's16le',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 128 * 1024 * 1024 },
  );
  const mp3ToneAnalysis = detectToneOnsetsFromPcmS16Le(mp3Pcm, sampleRate);
  const mp3AvSync = compareAvSyncMarkers(flashAnalysis.onsetMs, mp3ToneAnalysis.onsetMs, {
    maxSyncDriftMs,
  });

  const failures = [
    ...mp4AvSync.failures.map((f) => `[MP4 A/V sync] ${f}`),
    ...mp3AvSync.failures.map((f) => `[MP3 vs MP4-flash sync] ${f}`),
  ];

  return {
    passed: failures.length === 0,
    frameCount: lumaFrames.length,
    flashAnalysis,
    mp4ToneAnalysis,
    mp3ToneAnalysis,
    mp4AvSync,
    mp3AvSync,
    failures,
  };
}

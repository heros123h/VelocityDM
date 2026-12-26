import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyVideoCandidate,
  type VideoCandidateInput,
} from '../utils/video-candidate.ts';

test('accepts synthetic HLS metadata', () => {
  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    }),
    'hls',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/VARIANT.M3U8',
      contentType: 'Application/Vnd.Apple.MpegURL; charset=utf-8',
    }),
    'hls',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/legacy.m3u8',
      contentType: 'application/x-mpegurl',
    }),
    'hls',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/no-mime.m3u8',
    }),
    'hls',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/small-manifest.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
      contentLength: 512,
    }),
    'hls',
  );
});

test('accepts synthetic DASH metadata', () => {
  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/dash/manifest.mpd',
      contentType: 'application/dash+xml',
    }),
    'dash',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/dash/MANIFEST.MPD',
      contentType: 'APPLICATION/DASH+XML; charset=utf-8',
    }),
    'dash',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/dash/no-mime.mpd',
    }),
    'dash',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/dash/small-manifest.mpd',
      contentType: 'application/dash+xml',
      contentLength: 1024,
    }),
    'dash',
  );
});

test('accepts synthetic direct MP4 metadata above 1,000,000 bytes', () => {
  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'video/mp4',
      contentLength: 1_000_001,
    }),
    'mp4',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/direct/CLIP.MP4',
      contentType: 'VIDEO/MP4; codecs="avc1.42E01E"',
      contentLength: 2_500_000,
    }),
    'mp4',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/direct/no-mime.mp4',
      contentLength: 1_000_001,
    }),
    'mp4',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/direct/max-safe.mp4',
      contentType: 'video/mp4',
      contentLength: Number.MAX_SAFE_INTEGER,
    }),
    'mp4',
  );
});

test('accepts synthetic direct WebM metadata above 1,000,000 bytes', () => {
  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/direct/clip.webm',
      contentType: 'video/webm',
      contentLength: 1_000_001,
    }),
    'webm',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/direct/CLIP.WEBM',
      contentType: 'Video/WebM; codecs="vp9, opus"',
      contentLength: 5_000_000,
    }),
    'webm',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/direct/no-mime.webm',
      contentLength: 1_000_001,
    }),
    'webm',
  );
});

test('remains pure without mutating input or returning supplied values', () => {
  const frozenInput = Object.freeze({
    pathname: '/fixtures/hls/pure-check.m3u8',
    contentType: 'application/vnd.apple.mpegurl',
    contentLength: 2048,
  });

  const first = classifyVideoCandidate(frozenInput);
  const second = classifyVideoCandidate(frozenInput);

  assert.equal(first, 'hls');
  assert.equal(second, 'hls');
  assert.notEqual(first, frozenInput.pathname);
  assert.notEqual(first, frozenInput.contentType);
});

test('rejects pathnames containing queries or fragments', () => {
  const cases: VideoCandidateInput[] = [
    {
      pathname: '/fixtures/hls/master.m3u8?token=synthetic',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/hls/master.m3u8?',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/dash/manifest.mpd#segment-1',
      contentType: 'application/dash+xml',
    },
    {
      pathname: '/fixtures/dash/manifest.mpd#',
      contentType: 'application/dash+xml',
    },
    {
      pathname: '/fixtures/direct/clip.mp4?download=1',
      contentType: 'video/mp4',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.webm#t=10',
      contentType: 'video/webm',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/hls/master.m3u8?a=1#b',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/?nested=1/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/#nested/manifest.mpd',
      contentType: 'application/dash+xml',
    },
  ];

  for (const input of cases) {
    assert.equal(classifyVideoCandidate(input), null);
  }
});

test('rejects non-exact, unsupported, or malformed pathnames', () => {
  const cases: VideoCandidateInput[] = [
    { pathname: '', contentType: 'application/vnd.apple.mpegurl' },
    { pathname: '   ', contentType: 'application/vnd.apple.mpegurl' },
    {
      pathname: 'https://example.invalid/fixtures/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: 'fixtures/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/master.m3u8/segment',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/master.m3u8/',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/master.m3u8.txt',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/manifest.mpd.gz',
      contentType: 'application/dash+xml',
    },
    {
      pathname: '/fixtures/clip.mp4.part',
      contentType: 'video/mp4',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/clip.webm.bak',
      contentType: 'video/webm',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/master.m3u8 ',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: ' /fixtures/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/clipmp4',
      contentType: 'video/mp4',
      contentLength: 2_000_000,
    },
    {
      pathname: '/.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/.mp4',
      contentType: 'video/mp4',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/clip.mkv',
      contentType: 'video/x-matroska',
      contentLength: 5_000_000,
    },
    {
      pathname: '/fixtures/segment.ts',
      contentType: 'video/mp2t',
      contentLength: 5_000_000,
    },
  ];

  for (const input of cases) {
    assert.equal(classifyVideoCandidate(input), null);
  }
});

test('rejects ambiguous, mismatched, or malformed MIME types for manifests', () => {
  const cases: VideoCandidateInput[] = [
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/dash+xml',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'video/mp4',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/octet-stream',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'text/plain',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'text/html',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: '',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: '   ',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: '; charset=utf-8',
    },
    {
      pathname: '/fixtures/dash/manifest.mpd',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/dash/manifest.mpd',
      contentType: 'video/webm',
    },
    {
      pathname: '/fixtures/dash/manifest.mpd',
      contentType: 'application/xml',
    },
    {
      pathname: '/fixtures/dash/manifest.mpd',
      contentType: 'text/xml',
    },
    {
      pathname: '/fixtures/dash/manifest.mpd',
      contentType: 'application/octet-stream',
    },
    {
      pathname: '/fixtures/dash/manifest.mpd',
      contentType: 'not-a-mime-type',
    },
  ];

  for (const input of cases) {
    assert.equal(classifyVideoCandidate(input), null);
  }
});

test('rejects direct MP4 and WebM with missing, threshold, or malformed sizes', () => {
  const cases: VideoCandidateInput[] = [
    {
      pathname: '/fixtures/direct/missing-size.mp4',
      contentType: 'video/mp4',
    },
    {
      pathname: '/fixtures/direct/missing-size.webm',
      contentType: 'video/webm',
    },
    {
      pathname: '/fixtures/direct/exact-threshold.mp4',
      contentType: 'video/mp4',
      contentLength: 1_000_000,
    },
    {
      pathname: '/fixtures/direct/exact-threshold.webm',
      contentType: 'video/webm',
      contentLength: 1_000_000,
    },
    {
      pathname: '/fixtures/direct/below-threshold.mp4',
      contentType: 'video/mp4',
      contentLength: 999_999,
    },
    {
      pathname: '/fixtures/direct/zero.webm',
      contentType: 'video/webm',
      contentLength: 0,
    },
    {
      pathname: '/fixtures/direct/negative.mp4',
      contentType: 'video/mp4',
      contentLength: -2_000_000,
    },
    {
      pathname: '/fixtures/direct/fractional-near-threshold.mp4',
      contentType: 'video/mp4',
      contentLength: 1_000_000.5,
    },
    {
      pathname: '/fixtures/direct/fractional.webm',
      contentType: 'video/webm',
      contentLength: 1_500_000.25,
    },
    {
      pathname: '/fixtures/direct/nan.mp4',
      contentType: 'video/mp4',
      contentLength: Number.NaN,
    },
    {
      pathname: '/fixtures/direct/infinity.mp4',
      contentType: 'video/mp4',
      contentLength: Number.POSITIVE_INFINITY,
    },
    {
      pathname: '/fixtures/direct/neg-infinity.webm',
      contentType: 'video/webm',
      contentLength: Number.NEGATIVE_INFINITY,
    },
    {
      pathname: '/fixtures/direct/unsafe-int.mp4',
      contentType: 'video/mp4',
      contentLength: Number.MAX_SAFE_INTEGER + 1,
    },
  ];

  for (const input of cases) {
    assert.equal(classifyVideoCandidate(input), null);
  }
});

test('rejects direct MP4 and WebM with mismatched, ambiguous, or malformed MIME types', () => {
  const cases: VideoCandidateInput[] = [
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'video/webm',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'audio/mp4',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'application/octet-stream',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'text/html',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: '',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: '   ',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'video/',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.webm',
      contentType: 'video/mp4',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.webm',
      contentType: 'audio/webm',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.webm',
      contentType: 'application/octet-stream',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.webm',
      contentType: 'application/dash+xml',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.webm',
      contentType: 'invalid',
      contentLength: 2_000_000,
    },
  ];

  for (const input of cases) {
    assert.equal(classifyVideoCandidate(input), null);
  }
});

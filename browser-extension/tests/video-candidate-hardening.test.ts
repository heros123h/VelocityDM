import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyVideoCandidate,
  type VideoCandidateInput,
} from '../utils/video-candidate.ts';

test('rejects malformed MIME tail', () => {
  const cases: VideoCandidateInput[] = [
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl; invalid',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl;',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl; ; charset=utf-8',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl; =utf-8',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl; charset=',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl; bad name=utf-8',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl; charset=utf 8',
    },
    {
      pathname: '/fixtures/dash/manifest.mpd',
      contentType: 'application/dash+xml; profile=a/b',
    },
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'video/mp4; codecs="avc1.42E01E',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'video/mp4; codecs="avc1.42E01E"trailing',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'video/mp4; codecs="avc1\\"',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.webm',
      contentType: 'video/webm; codecs=vp9, opus',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'video/mp4; codecs=avc1.42E01E,mp4a.40.2',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl; charset=utf-8, text/plain',
    },
    {
      pathname: '/fixtures/dash/manifest.mpd',
      contentType: 'application/dash+xml, text/html',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl; charset=utf-8\r\nX-Test: 1',
    },
    {
      pathname: '/fixtures/dash/manifest.mpd',
      contentType: 'application/dash+xml; charset=utf-8\n',
    },
    {
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'video/mp4; codecs="avc1\u0000"',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip.webm',
      contentType: 'video/webm; codecs="vp9\u007f"',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: '\r\napplication/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl\u001f',
    },
  ];

  for (const input of cases) {
    assert.equal(classifyVideoCandidate(input), null);
  }
});

test('accepts canonical valid MIME parameter syntax', () => {
  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/variant.m3u8',
      contentType: 'Application/Vnd.Apple.MpegURL; charset=utf-8',
    }),
    'hls',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/quoted-charset.m3u8',
      contentType: 'application/x-mpegurl; charset="utf-8"',
    }),
    'hls',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/dash/manifest.mpd',
      contentType: 'APPLICATION/DASH+XML; charset=utf-8',
    }),
    'dash',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/direct/clip.mp4',
      contentType: 'VIDEO/MP4; codecs="avc1.42E01E"',
      contentLength: 2_500_000,
    }),
    'mp4',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/direct/multi-param.mp4',
      contentType: 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"; charset=utf-8',
      contentLength: 2_500_000,
    }),
    'mp4',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/direct/clip.webm',
      contentType: 'Video/WebM; codecs="vp9, opus"',
      contentLength: 5_000_000,
    }),
    'webm',
  );
});

test('requires single-slash pathname without scheme-relative // or raw backslashes', () => {
  const rejected: VideoCandidateInput[] = [
    {
      pathname: '//example.invalid/fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '//example.invalid/fixtures/dash/manifest.mpd',
      contentType: 'application/dash+xml',
    },
    {
      pathname: '//example.invalid/fixtures/direct/clip.mp4',
      contentType: 'video/mp4',
      contentLength: 2_000_000,
    },
    {
      pathname: '///fixtures/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures//hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/direct//clip.webm',
      contentType: 'video/webm',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures\\hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/hls\\master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '\\fixtures\\dash\\manifest.mpd',
      contentType: 'application/dash+xml',
    },
    {
      pathname: '/fixtures/direct/clip\\1.mp4',
      contentType: 'video/mp4',
      contentLength: 2_000_000,
    },
  ];

  for (const input of rejected) {
    assert.equal(classifyVideoCandidate(input), null);
  }

  assert.equal(
    classifyVideoCandidate({
      pathname: '/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    }),
    'hls',
  );
});

test('rejects invalid percent escapes and keeps encoded dots literal', () => {
  const rejected: VideoCandidateInput[] = [
    {
      pathname: '/fixtures/hls/master%.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/hls/master%2.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/hls/master%ZZ.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/dash/manifest%2G.mpd',
      contentType: 'application/dash+xml',
    },
    {
      pathname: '/fixtures/direct/clip%g0.mp4',
      contentType: 'video/mp4',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/%2/hls/master.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/direct/clip%20%2.webm',
      contentType: 'video/webm',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/hls/master%2Em3u8',
      contentType: 'application/vnd.apple.mpegurl',
    },
    {
      pathname: '/fixtures/dash/manifest%2empd',
      contentType: 'application/dash+xml',
    },
    {
      pathname: '/fixtures/direct/clip%2Emp4',
      contentType: 'video/mp4',
      contentLength: 2_000_000,
    },
    {
      pathname: '/fixtures/direct/clip%2ewebm',
      contentType: 'video/webm',
      contentLength: 2_000_000,
    },
  ];

  for (const input of rejected) {
    assert.equal(classifyVideoCandidate(input), null);
  }

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/master%20list.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    }),
    'hls',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/dash/manifest%2D1%5fhd.mpd',
      contentType: 'application/dash+xml',
    }),
    'dash',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/%2E.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    }),
    'hls',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/%2e%2e.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    }),
    'hls',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/direct/clip%2Ev2.webm',
      contentType: 'video/webm',
      contentLength: 2_000_000,
    }),
    'webm',
  );
});

test('rejects known zero-size manifests while allowing absent or positive sizes', () => {
  const rejected: VideoCandidateInput[] = [
    {
      pathname: '/fixtures/hls/empty.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
      contentLength: 0,
    },
    {
      pathname: '/fixtures/hls/empty-no-mime.m3u8',
      contentLength: 0,
    },
    {
      pathname: '/fixtures/hls/neg-zero.m3u8',
      contentType: 'application/x-mpegurl',
      contentLength: -0,
    },
    {
      pathname: '/fixtures/dash/empty.mpd',
      contentType: 'application/dash+xml',
      contentLength: 0,
    },
    {
      pathname: '/fixtures/dash/empty-no-mime.mpd',
      contentLength: 0,
    },
    {
      pathname: '/fixtures/hls/negative.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
      contentLength: -1,
    },
    {
      pathname: '/fixtures/dash/fractional.mpd',
      contentType: 'application/dash+xml',
      contentLength: 0.5,
    },
    {
      pathname: '/fixtures/hls/nan.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
      contentLength: Number.NaN,
    },
    {
      pathname: '/fixtures/dash/infinity.mpd',
      contentType: 'application/dash+xml',
      contentLength: Number.POSITIVE_INFINITY,
    },
  ];

  for (const input of rejected) {
    assert.equal(classifyVideoCandidate(input), null);
  }

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/absent-size.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
    }),
    'hls',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/dash/absent-size.mpd',
      contentType: 'application/dash+xml',
    }),
    'dash',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/hls/min-positive.m3u8',
      contentType: 'application/vnd.apple.mpegurl',
      contentLength: 1,
    }),
    'hls',
  );

  assert.equal(
    classifyVideoCandidate({
      pathname: '/fixtures/dash/min-positive.mpd',
      contentType: 'application/dash+xml',
      contentLength: 1,
    }),
    'dash',
  );
});

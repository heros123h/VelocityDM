import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createLabLimitedInvoke } from '../lab-limited-invoke.ts';

const FIXTURE_URL = 'http://127.0.0.1:39393/lab/fixture.bin';
const CANDIDATE_URL = 'http://127.0.0.1:39393/lab/other.bin';

function recordingBackend() {
  const calls = [];
  const invoke = async (command, args) => {
    calls.push({ command, args });
    return { ok: true };
  };
  return { calls, invoke };
}

test('lab invoke refuses a different URL before backend invocation', async () => {
  const backend = recordingBackend();
  const labInvoke = createLabLimitedInvoke(FIXTURE_URL, backend.invoke);

  const envelope = Object.freeze({
    input: Object.freeze({
      url: CANDIDATE_URL,
      path: 'C:/velocity-lab/out/other-candidate.bin',
    }),
  });

  await assert.rejects(
    labInvoke('create_download', envelope),
    undefined,
    'MVPUI06_LAB_STRICT_URL_RED',
  );
  assert.equal(backend.calls.length, 0);
});

test('lab invoke forwards the exact allowed URL unchanged', async () => {
  const backend = recordingBackend();
  const labInvoke = createLabLimitedInvoke(FIXTURE_URL, backend.invoke);

  const envelope = Object.freeze({
    req: Object.freeze({ url: FIXTURE_URL }),
  });

  await labInvoke('probe_url', envelope);

  assert.equal(backend.calls.length, 1);
  assert.equal(backend.calls[0]?.command, 'probe_url');
  assert.equal(backend.calls[0]?.args, envelope);
});

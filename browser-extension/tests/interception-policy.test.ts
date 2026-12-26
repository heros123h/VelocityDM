import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateInterceptionPolicy } from '../utils/interception-policy.ts';
import type {
  DesktopAcknowledgementRecord,
  InterceptionEvaluationInput,
} from '../utils/interception-policy.ts';

function createValidInput(): InterceptionEvaluationInput {
  return {
    config: {
      optIn: true,
      allowedSuffixes: ['.zip', '.iso'],
    },
    download: {
      downloadId: 'syn-dl-001',
      fileName: 'archive.zip',
      altHeld: false,
    },
    acknowledgement: {
      downloadId: 'syn-dl-001',
      online: true,
      accepted: true,
      fresh: true,
    },
  };
}

test('matching acknowledgement accepts handoff', () => {
  assert.equal(evaluateInterceptionPolicy(createValidInput()), 'handoff-accepted');

  const upperFileName = createValidInput();
  assert.equal(
    evaluateInterceptionPolicy({
      ...upperFileName,
      download: {
        ...upperFileName.download,
        fileName: 'Release-Archive.ZIP',
      },
    }),
    'handoff-accepted',
  );

  const upperAllowlist = createValidInput();
  assert.equal(
    evaluateInterceptionPolicy({
      ...upperAllowlist,
      config: {
        ...upperAllowlist.config,
        allowedSuffixes: ['.ISO'],
      },
      download: {
        ...upperAllowlist.download,
        fileName: 'installer.iso',
      },
    }),
    'handoff-accepted',
  );
});

test('non-true opt-in keeps browser', () => {
  const base = createValidInput();

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      config: { ...base.config, optIn: false },
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      config: { ...base.config, optIn: 'true' as unknown as boolean },
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      config: { ...base.config, optIn: 1 as unknown as boolean },
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      config: { ...base.config, optIn: undefined as unknown as boolean },
    }),
    'keep-browser',
  );
});

test('held or non-explicit Alt keeps browser', () => {
  const base = createValidInput();

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      download: { ...base.download, altHeld: true },
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      download: { ...base.download, altHeld: undefined as unknown as boolean },
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      download: { ...base.download, altHeld: null as unknown as boolean },
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      download: { ...base.download, altHeld: 0 as unknown as boolean },
    }),
    'keep-browser',
  );
});

test('non-allowlisted filename suffix keeps browser', () => {
  const base = createValidInput();

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      download: { ...base.download, fileName: 'notes.txt' },
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      download: { ...base.download, fileName: 'archive.zip.txt' },
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      download: { ...base.download, fileName: 'myzip' },
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      download: { ...base.download, fileName: '.zip' },
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      config: { ...base.config, allowedSuffixes: [] },
    }),
    'keep-browser',
  );
});

test('missing acknowledgement keeps browser', () => {
  const base = createValidInput();

  assert.equal(
    evaluateInterceptionPolicy({
      config: base.config,
      download: base.download,
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      acknowledgement: undefined,
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      acknowledgement: null,
    }),
    'keep-browser',
  );
});

test('offline acknowledgement keeps browser', () => {
  const base = createValidInput();

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      acknowledgement: {
        downloadId: base.download.downloadId,
        online: false,
        accepted: true,
        fresh: true,
      },
    }),
    'keep-browser',
  );
});

test('malformed acknowledgement keeps browser', () => {
  const base = createValidInput();

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      acknowledgement: {} as unknown as DesktopAcknowledgementRecord,
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      acknowledgement: 'accepted' as unknown as DesktopAcknowledgementRecord,
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      acknowledgement: {
        downloadId: base.download.downloadId,
        online: 'yes',
        accepted: 1,
        fresh: true,
      } as unknown as DesktopAcknowledgementRecord,
    }),
    'keep-browser',
  );

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      download: { ...base.download, downloadId: '' },
      acknowledgement: {
        downloadId: '',
        online: true,
        accepted: true,
        fresh: true,
      },
    }),
    'keep-browser',
  );
});

test('mismatched download ID acknowledgement keeps browser', () => {
  const base = createValidInput();

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      acknowledgement: {
        downloadId: 'syn-dl-999',
        online: true,
        accepted: true,
        fresh: true,
      },
    }),
    'keep-browser',
  );
});

test('stale acknowledgement keeps browser', () => {
  const base = createValidInput();

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      acknowledgement: {
        downloadId: base.download.downloadId,
        online: true,
        accepted: true,
        fresh: false,
      },
    }),
    'keep-browser',
  );
});

test('denied acknowledgement keeps browser', () => {
  const base = createValidInput();

  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      acknowledgement: {
        downloadId: base.download.downloadId,
        online: true,
        accepted: false,
        fresh: true,
      },
    }),
    'keep-browser',
  );
});

test('raw frozen host reply cannot correlate browser download', () => {
  const base = createValidInput();

  // The frozen NMH wire response must not be upgraded by copying the current
  // download id onto the acknowledgement; without downloadId, online, and fresh
  // from the host, the browser must keep the download.
  assert.equal(
    evaluateInterceptionPolicy({
      ...base,
      acknowledgement: {
        ok: true,
        accepted: true,
        appVersion: '1.0.0',
      } as unknown as DesktopAcknowledgementRecord,
    }),
    'keep-browser',
  );
});

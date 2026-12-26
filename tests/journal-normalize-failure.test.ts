import assert from 'node:assert/strict';
import test from 'node:test';
import { PierError } from '../packages/core/src/index.ts';
import { normalizeSendFailure } from '../apps/daemon/src/storage/journal-logic.ts';
import {
  extractSendFailureFacts,
  reportSendFailureDiagnostic,
  setSendFailureDiagnosticSink,
  type SendFailureFacts,
} from '../apps/daemon/src/storage/send-failure-diagnostics.ts';
import { deliverClaimedOperation } from '../apps/daemon/src/journal.ts';

function errWithCode(code: string, message?: string): NodeJS.ErrnoException {
  const error = new Error(message ?? `boom ${code}`) as NodeJS.ErrnoException;
  error.code = code;
  error.errno = 1;
  return error;
}

test('R1 normalizeSendFailure passes typed PierError through untouched', () => {
  const typed = new PierError('session_access_denied', 'nope', 403);
  assert.equal(normalizeSendFailure(typed), typed);

  const crossRealm = Object.create(PierError.prototype) as PierError;
  Object.defineProperty(crossRealm, Symbol.for('ai-pier.error.v1'), { value: true });
  Object.assign(crossRealm, { code: 'runtime_not_found', status: 404, message: 'x' });
  assert.equal(normalizeSendFailure(crossRealm), crossRealm);
});

test('R1 ENOSPC/EMFILE/ENFILE map to deterministic runtime_resource_exhausted/503', () => {
  for (const code of ['ENOSPC', 'EMFILE', 'ENFILE']) {
    const normalized = normalizeSendFailure(errWithCode(code, `watch ${code}`));
    assert.equal(normalized.code, 'runtime_resource_exhausted', code);
    assert.equal(normalized.status, 503, code);
    assert.match(normalized.message, /资源不足/);
  }
});

test('R1 ECONNREFUSED/ENOENT map to deterministic runtime_unavailable/503', () => {
  for (const code of ['ECONNREFUSED', 'ENOENT']) {
    const normalized = normalizeSendFailure(errWithCode(code, `spawn codex ${code}`));
    assert.equal(normalized.code, 'runtime_unavailable', code);
    assert.equal(normalized.status, 503, code);
  }
});

test('R1 post-connect interruptions and untyped failures stay delivery_unknown/502', () => {
  for (const code of ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED']) {
    const normalized = normalizeSendFailure(errWithCode(code, 'socket closed'));
    assert.equal(normalized.code, 'delivery_unknown', code);
    assert.equal(normalized.status, 502, code);
  }
  assert.equal(
    normalizeSendFailure(new TypeError('cannot read properties')).code,
    'delivery_unknown',
  );
  assert.equal(normalizeSendFailure(new Error('plain')).status, 502);
  assert.equal(normalizeSendFailure('string failure').code, 'delivery_unknown');
  assert.equal(normalizeSendFailure(null).code, 'delivery_unknown');
  assert.equal(normalizeSendFailure(undefined).code, 'delivery_unknown');
});

test('R1 diagnostics extract name/code/errno and sanitize credentials and truncate', () => {
  const cause = errWithCode(
    'ENOSPC',
    'write failed authorization: Bearer abcdefghijklmnopqrstuvwxyz123456 disk full',
  );
  const facts = extractSendFailureFacts(cause);
  assert.equal(facts.classification, 'resource_exhausted');
  assert.equal(facts.errorName, 'Error');
  assert.equal(facts.errorCode, 'ENOSPC');
  assert.equal(facts.errno, 1);
  assert.doesNotMatch(facts.message, /abcdefghijklmnopqrstuvwxyz123456/);
  assert.doesNotMatch(facts.message, /write failed|authorization|Bearer|disk full/i);
  assert.equal(facts.message, 'Error (ENOSPC): resource_exhausted');
  assert.ok(facts.stackFrames.length > 0);
  assert.ok(facts.stackFrames.length <= 4);

  const longMessage = 'x'.repeat(1000);
  const longFacts = extractSendFailureFacts(new Error(longMessage));
  assert.ok(longFacts.message.length <= 241);
  assert.equal(longFacts.classification, 'unknown');

  const querySecret = extractSendFailureFacts(
    new Error('GET /ws?ticket=supersecretticketvalue123456 failed'),
  );
  assert.doesNotMatch(querySecret.message, /supersecretticketvalue123456/);
});

test('R1 reportSendFailureDiagnostic routes sanitized facts to the installed sink', () => {
  const received: SendFailureFacts[] = [];
  const previous = setSendFailureDiagnosticSink((facts) => received.push(facts));
  try {
    reportSendFailureDiagnostic(errWithCode('EMFILE'));
    assert.equal(received.length, 1);
    assert.equal(received[0]!.errorCode, 'EMFILE');
    assert.equal(received[0]!.classification, 'resource_exhausted');
  } finally {
    setSendFailureDiagnosticSink(previous);
  }
});

test('R1 deliverClaimedOperation logs bare causes and persists deterministic failed state', async () => {
  const events: SendFailureFacts[] = [];
  const previous = setSendFailureDiagnosticSink((facts) => events.push(facts));
  const reconciled: Array<{ state: string; error?: { code: string; status: number } }> = [];
  const journal = {
    async reconcileOperation(
      id: string,
      outcome: { state: string; error?: { code: string; message: string; status: number } },
    ) {
      reconciled.push(outcome);
    },
    sessionCredentials: {
      async create(id: string, _scope: unknown, deliver: () => Promise<unknown>) {
        return deliver();
      },
    },
  };
  try {
    await assert.rejects(
      deliverClaimedOperation(
        journal as never,
        'op-r1-1',
        async () => {
          throw errWithCode('ENOSPC');
        },
        { cwd: '/tmp', kind: 'send' } as never,
      ),
      (error: unknown) =>
        error instanceof PierError &&
        error.code === 'runtime_resource_exhausted' &&
        error.status === 503,
    );
    assert.equal(events.length, 1);
    assert.equal(events[0]!.errorCode, 'ENOSPC');
    assert.equal(reconciled.length, 1);
    assert.equal(reconciled[0]!.state, 'failed');
    assert.equal(reconciled[0]!.error?.code, 'runtime_resource_exhausted');
    assert.equal(reconciled[0]!.error?.status, 503);
  } finally {
    setSendFailureDiagnosticSink(previous);
  }
});

test('R1 deliverClaimedOperation keeps in-flight disconnect as unknown state', async () => {
  const previous = setSendFailureDiagnosticSink(() => undefined);
  const reconciled: Array<{ state: string; error?: { code: string } }> = [];
  const journal = {
    async reconcileOperation(
      _id: string,
      outcome: { state: string; error?: { code: string; message: string; status: number } },
    ) {
      reconciled.push(outcome);
    },
    sessionCredentials: {
      async create(_id: string, _scope: unknown, deliver: () => Promise<unknown>) {
        return deliver();
      },
    },
  };
  try {
    await assert.rejects(
      deliverClaimedOperation(
        journal as never,
        'op-r1-2',
        async () => {
          throw new Error('socket hang up');
        },
        { cwd: '/tmp', kind: 'send' } as never,
      ),
      { code: 'delivery_unknown', status: 502 },
    );
    assert.equal(reconciled[0]!.state, 'unknown');
    assert.equal(reconciled[0]!.error?.code, 'delivery_unknown');
  } finally {
    setSendFailureDiagnosticSink(previous);
  }
});

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  CLI_NOT_INSTALLED_CODE,
  normalizeSourceIssueSeverity,
  isWarningSourceIssue,
  type Agent,
  type Session,
  type SourceIssue,
} from '../packages/core/src/index.ts';
import { listSchema, catalogUpdateSchema } from '../apps/daemon/src/device-wire.ts';
import { EventStore } from '../apps/daemon/src/event-store.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { mergeDeviceSnapshot } from '../apps/daemon/src/storage/devices-logic.ts';

const warningIssue: SourceIssue = {
  agent: 'agy',
  code: CLI_NOT_INSTALLED_CODE,
  message: '未检测到本机 Agy CLI，安装后即可使用。',
  severity: 'warning',
};

const errorIssue: SourceIssue = {
  agent: 'codex',
  code: 'source_timeout',
  message: 'Codex 目录扫描超时。',
  severity: 'error',
};

test('normalizeSourceIssueSeverity keeps explicit severity and applies the canonical code default', () => {
  assert.equal(normalizeSourceIssueSeverity('cli_not_installed', 'warning'), 'warning');
  assert.equal(normalizeSourceIssueSeverity('source_timeout', 'error'), 'error');
  // Explicit severity wins even when it disagrees with the canonical code.
  assert.equal(normalizeSourceIssueSeverity('cli_not_installed', 'error'), 'error');
  assert.equal(normalizeSourceIssueSeverity('source_timeout', 'warning'), 'warning');
  // Backward compatibility: older producers omit severity entirely.
  assert.equal(normalizeSourceIssueSeverity(CLI_NOT_INSTALLED_CODE), 'warning');
  assert.equal(normalizeSourceIssueSeverity('duplicate_session'), 'error');
  assert.equal(normalizeSourceIssueSeverity('source_unavailable'), 'error');
  assert.equal(isWarningSourceIssue({ code: CLI_NOT_INSTALLED_CODE }), true);
  assert.equal(isWarningSourceIssue({ code: 'source_timeout' }), false);
  assert.equal(isWarningSourceIssue({ code: 'source_timeout', severity: 'warning' }), true);
});

test('listSchema preserves severity through JSON wire serialization and rejects unknown levels', () => {
  const wire = JSON.parse(JSON.stringify({ sessions: [], issues: [warningIssue, errorIssue] }));
  const parsed = listSchema.parse(wire);
  assert.equal(parsed.issues[0]?.severity, 'warning');
  assert.equal(parsed.issues[1]?.severity, 'error');

  // Old nodes without severity stay valid and the field stays absent.
  const legacy = listSchema.parse({
    sessions: [],
    issues: [{ agent: 'claude', code: 'source_unavailable', message: 'x' }],
  });
  assert.equal(legacy.issues[0]?.severity, undefined);

  // catalog updates use the same contract.
  const update = catalogUpdateSchema.parse({
    sessions: [],
    issues: [warningIssue],
    eventBaseline: { epoch: randomUUID(), cursor: 3 },
  });
  assert.equal(update.issues[0]?.severity, 'warning');

  assert.throws(
    () =>
      listSchema.parse({
        sessions: [],
        issues: [
          {
            agent: 'agy',
            code: 'cli_not_installed',
            message: 'x',
            severity: 'info',
          },
        ],
      }),
    /severity/,
  );
});

test('event store persists source-issue severity across a catalog snapshot and restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-severity-event-'));
  let store = new EventStore(dir);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  store.catalog({ sessions: [], issues: [warningIssue, errorIssue] }, () => true, ['agy', 'codex']);
  const snapshot = store.catalogAfter(0);
  assert.ok(snapshot);
  assert.deepEqual(
    snapshot.list.issues.map((issue) => [issue.code, issue.severity]),
    [
      ['cli_not_installed', 'warning'],
      ['source_timeout', 'error'],
    ],
  );
  store.close();

  store = new EventStore(dir);
  const reopened = store.catalogAfter(0);
  assert.ok(reopened);
  assert.equal(reopened.list.issues[0]?.severity, 'warning');
  assert.equal(reopened.list.issues[1]?.severity, 'error');
});

test('hub devices store keeps warning severity on the cross-device snapshot path', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-severity-device-'));
  const hub = new DevicesStore(dir, 'Hub');
  t.after(() => {
    hub.close();
    return rm(dir, { recursive: true, force: true });
  });
  const deviceId = randomUUID();
  hub.enroll(deviceId, 'Laptop', 'test-credential', 'owner-1');
  hub.snapshot(deviceId, [], [warningIssue]);
  const device = hub.get(deviceId);
  assert.ok(device);
  assert.equal(device.issues.length, 1);
  assert.equal(device.issues[0]?.code, 'cli_not_installed');
  assert.equal(device.issues[0]?.severity, 'warning');

  // A new store instance reads the same durable row.
  hub.close();
  const reopened = new DevicesStore(dir, 'Hub');
  t.after(() => reopened.close());
  const durable = reopened.get(deviceId);
  assert.equal(durable?.issues[0]?.severity, 'warning');
});

function makeSession(agent: Agent, id: string): Session {
  return {
    id,
    nativeId: id,
    agent,
    title: id,
    cwd: '/tmp/pier-severity',
    updatedAt: '2026-12-18T00:00:00.000Z',
    activity: { state: 'idle' },
  };
}

test('mergeDeviceSnapshot keeps warning-only incoming sessions and preserves error agents', () => {
  const previous = [makeSession('agy', 'old-agy'), makeSession('codex', 'old-codex')];
  const incoming = [makeSession('agy', 'new-agy'), makeSession('codex', 'new-codex')];

  const warningMerged = mergeDeviceSnapshot(previous, incoming, [warningIssue]);
  assert.deepEqual(
    warningMerged.map((session) => session.id),
    ['new-agy', 'new-codex'],
  );

  const errorMerged = mergeDeviceSnapshot(previous, incoming, [errorIssue]);
  assert.deepEqual(
    errorMerged.map((session) => session.id),
    ['new-agy', 'old-codex'],
  );

  const mixedMerged = mergeDeviceSnapshot(previous, incoming, [warningIssue, errorIssue]);
  assert.deepEqual(
    mixedMerged.map((session) => session.id),
    ['new-agy', 'old-codex'],
  );
});

test('event store reconciles removed sessions for warning-only agents but blocks error agents', async (t) => {
  const warningDir = await mkdtemp(join(tmpdir(), 'pier-severity-warning-cleanup-'));
  const warningStore = new EventStore(warningDir);
  t.after(async () => {
    warningStore.close();
    await rm(warningDir, { recursive: true, force: true });
  });
  const warningSession = makeSession('agy', 'warning-session');
  warningStore.catalog({ sessions: [warningSession], issues: [] }, () => true, ['agy']);
  assert.equal(warningStore.catalogAfter(0)?.list.sessions.length, 1);

  warningStore.catalog({ sessions: [], issues: [warningIssue] }, () => true, ['agy']);
  assert.equal(warningStore.catalogAfter(0)?.list.sessions.length, 0);

  const errorDir = await mkdtemp(join(tmpdir(), 'pier-severity-error-keep-'));
  const errorStore = new EventStore(errorDir);
  t.after(async () => {
    errorStore.close();
    await rm(errorDir, { recursive: true, force: true });
  });
  const errorSession = makeSession('codex', 'error-session');
  errorStore.catalog({ sessions: [errorSession], issues: [] }, () => true, ['codex']);
  assert.equal(errorStore.catalogAfter(0)?.list.sessions.length, 1);

  errorStore.catalog({ sessions: [], issues: [errorIssue] }, () => true, ['codex']);
  const kept = errorStore.catalogAfter(0);
  assert.equal(kept?.list.sessions.length, 1);
  assert.equal(kept?.list.sessions[0]?.id, 'error-session');
});

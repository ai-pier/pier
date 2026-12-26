import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProjectKeyResolver } from '../src/attribution.ts';
import { scanRuntimeRootsIntoStore } from '../src/scanner.ts';
import { UsageStore } from '../src/store.ts';
import type { UsageStoreLike } from '../src/store-types.ts';

function claudeLine(id: string, inputTokens: number, padding = ''): string {
  return (
    JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-trunc',
      cwd: '/workspace/demo',
      timestamp: new Date().toISOString(),
      message: {
        id,
        model: 'claude-sonnet-4-5-20250929',
        content: padding ? [{ type: 'text', text: padding }] : [],
        usage: { input_tokens: inputTokens, output_tokens: 10 },
      },
    }) + '\n'
  );
}

test('truncated rescan completes deleteCallsBySourceFile -> upsertCalls -> saveWatermark atomically when aborted mid-write', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-usage-scanner-abort-'));
  const claudeRoot = join(dir, 'claude-home');
  const projectDir = join(claudeRoot, 'projects', 'demo');
  const file1 = join(projectDir, 'a-trunc.jsonl');
  const file2 = join(projectDir, 'b-second.jsonl');
  await mkdir(projectDir, { recursive: true });

  // Write a large initial file1 so its initial watermark byteOffset is large.
  await writeFile(file1, claudeLine('msg_old_1', 100, 'x'.repeat(2000)));
  await writeFile(file2, claudeLine('msg_file2_initial', 50));

  const inner = new UsageStore(dir);
  t.after(async () => {
    inner.close();
    await rm(dir, { recursive: true, force: true });
  });

  const roots = [
    {
      agent: 'claude',
      label: 'Claude Code',
      sourcePrefix: 'claude.local',
      rootDir: claudeRoot,
      identityNamespace: 'claude',
    },
  ];
  const common = {
    roots,
    deviceId: 'dev-local',
    providersById: new Map(),
    sessionProviderById: new Map(),
    projectResolver: new ProjectKeyResolver(),
  };

  // Initial scan persists both files and records file1's large byteOffset watermark.
  const first = await scanRuntimeRootsIntoStore({ store: inner, ...common });
  assert.equal(first.scannedFiles, 2);
  assert.equal(first.callsUpserted, 2);
  const oldWm = inner.getWatermark(file1);
  assert.ok(oldWm && oldWm.byteOffset > 2000);

  // Truncate & rewrite file1 with much smaller content AND append to file2.
  const smallContent = claudeLine('msg_new_small', 77);
  await writeFile(file1, smallContent);
  await writeFile(file2, claudeLine('msg_file2_initial', 50) + claudeLine('msg_file2_extra', 60));

  // Trigger abort RIGHT AFTER deleteCallsBySourceFile(file1) runs!
  let aborted = false;
  let deleteCalls = 0;
  let saveWatermarkCalls = 0;
  const spiedStore: UsageStoreLike = {
    ...inner,
    close: () => inner.close(),
    setMeta: (k, v) => inner.setMeta(k, v),
    getMeta: (k) => inner.getMeta(k),
    getEpoch: () => inner.getEpoch(),
    bumpEpoch: () => inner.bumpEpoch(),
    getLatestSyncSeq: () => inner.getLatestSyncSeq(),
    getNodeStatusSnapshot: () => inner.getNodeStatusSnapshot(),
    queryDelta: (o) => inner.queryDelta(o),
    upsertDeviceSyncState: (s) => inner.upsertDeviceSyncState(s),
    getDeviceSyncState: (id) => inner.getDeviceSyncState(id),
    listDeviceSyncStates: () => inner.listDeviceSyncStates(),
    listHistoricalDeviceIds: () => inner.listHistoricalDeviceIds(),
    queryDevice30dTotals: (o) => inner.queryDevice30dTotals(o),
    getWatermark: (p) => inner.getWatermark(p),
    saveWatermark: (wm) => {
      saveWatermarkCalls += 1;
      return inner.saveWatermark(wm);
    },
    resetAllWatermarks: () => inner.resetAllWatermarks(),
    commitFileScan: (commitInput) => {
      if (commitInput.replaceAllForFile) deleteCalls += 1;
      const res = inner.commitFileScan(commitInput);
      saveWatermarkCalls += 1;
      if (commitInput.filePath === file1) aborted = true;
      return res;
    },
    deleteCallsBySourceFile: (sourceFile, sourceKind) => {
      deleteCalls += 1;
      const deleted = inner.deleteCallsBySourceFile(sourceFile, sourceKind);
      if (sourceFile === file1) aborted = true;
      return deleted;
    },
    pruneDeviceCallsExcept: (d, k) => inner.pruneDeviceCallsExcept(d, k),
    deleteCallsByDevice: (d) => inner.deleteCallsByDevice(d),
    upsertCalls: (r, o) => inner.upsertCalls(r, o),
    pruneRetention: (n, o) => inner.pruneRetention(n, o),
    querySummary: (q, o) => inner.querySummary(q, o),
    queryTimeseries: (q, o) => inner.queryTimeseries(q, o),
    querySession: (s, o) => inner.querySession(s, o),
    querySessions: (q, o) => inner.querySessions(q, o),
    queryChannels: (o) => inner.queryChannels(o),
    queryCallsForExport: (q, o, l) => inner.queryCallsForExport(q, o, l),
  };

  await scanRuntimeRootsIntoStore({
    store: spiedStore,
    ...common,
    isAborted: () => aborted,
  });

  assert.equal(deleteCalls, 1, 'truncated file1 must delete old calls');
  assert.equal(
    saveWatermarkCalls,
    1,
    'file1 must still save its new watermark instead of aborting mid-mutation',
  );
  const newWm = inner.getWatermark(file1);
  assert.ok(newWm);
  assert.equal(
    newWm.byteOffset,
    Buffer.byteLength(smallContent, 'utf8'),
    'watermark must advance to the new truncated file size, never staying at stale old offset',
  );
  const callsAfter = inner.queryCallsForExport({}, {}, 100);
  assert.ok(
    callsAfter.some((c) => c.inputTokens === 77),
    'new call from truncated file1 must be persisted',
  );
  assert.ok(
    !callsAfter.some((c) => c.inputTokens === 100),
    'old call from truncated file1 must be gone',
  );
  assert.ok(
    !callsAfter.some((c) => c.inputTokens === 60),
    'abort must still stop between files before scanning file2',
  );
});

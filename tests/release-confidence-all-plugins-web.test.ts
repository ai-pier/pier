import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright';
import { PierClient } from '../packages/sdk/src/index.ts';
import { bundledPluginDisplay } from '../plugins/catalog.ts';
import {
  ALL_OFFICIAL_PLUGIN_PROBE_IDS,
  buildAllPluginsShare403Checks,
  runAllPluginsFunctionalProbes,
  runAllPluginsShare403Matrix,
} from '../scripts/release-confidence/all-plugins-probes.ts';
import {
  ALL_OFFICIAL_PLUGIN_UI_IDS,
  runAllPluginsWebUiMatrix,
} from '../scripts/release-confidence/all-plugins-ui.ts';
import {
  initJourneyGitWorkspace,
  writeJourneyRuntime,
} from '../scripts/release-confidence/journey-fixture.ts';
import {
  buildAllOfficialPluginManifest,
  isPidAlive,
  spawnIsolatedPierServe,
  waitForCondition,
} from '../scripts/release-confidence/process-harness.ts';

const repoRoot = resolve(import.meta.dirname, '..');

function sortedUnique(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

test('Release Confidence Layer 1b guard: 12 official plugin manifest & test matrix match plugins/catalog.ts 100%', () => {
  const catalogIds = sortedUnique(Object.keys(bundledPluginDisplay));
  const manifestIds = sortedUnique(buildAllOfficialPluginManifest(repoRoot).map((p) => p.id));
  const probeIds = sortedUnique(ALL_OFFICIAL_PLUGIN_PROBE_IDS);
  const uiIds = sortedUnique(ALL_OFFICIAL_PLUGIN_UI_IDS);
  const share403Ids = sortedUnique(
    buildAllPluginsShare403Checks('session-stub').map((c) => c.pluginId),
  );

  assert.equal(catalogIds.length, 12, 'expected 12 official bundled plugins in plugins/catalog.ts');
  assert.deepEqual(
    manifestIds,
    catalogIds,
    'buildAllOfficialPluginManifest must match Object.keys(bundledPluginDisplay) exactly',
  );
  assert.deepEqual(
    probeIds,
    catalogIds,
    'Dimension A functional probe matrix must cover every bundled official plugin',
  );
  assert.deepEqual(
    uiIds,
    catalogIds,
    'Dimension B Web UI matrix must cover every bundled official plugin',
  );
  assert.deepEqual(
    share403Ids,
    catalogIds,
    'Dimension C read-only Share 403 matrix must cover every bundled official plugin',
  );
});

test(
  'Release Confidence Layer 1b: all 12 official plugins real functional roundtrips + Web UI (light/dark/desktop/mobile) + Share 403 matrix',
  { timeout: 240_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-rc-all-12-plugins-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const stateDir = join(workDir, 'state');
    const homeDir = join(workDir, 'home');
    const projectDir = join(workDir, 'repo');

    await Promise.all([
      mkdir(stateDir, { recursive: true, mode: 0o700 }),
      initJourneyGitWorkspace(projectDir),
    ]);

    const manifest = buildAllOfficialPluginManifest(repoRoot);
    await writeFile(join(stateDir, 'plugins.json'), JSON.stringify(manifest, null, 2), 'utf8');
    const runtimeConfig = await writeJourneyRuntime(workDir, projectDir);

    // Local loopback HTTP server used by preview plugin functional roundtrip
    const loopbackServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body><h1>PIER_PREVIEW_LOOPBACK_OK</h1></body></html>');
    });
    loopbackServer.listen(0, '127.0.0.1');
    await once(loopbackServer, 'listening');
    t.after(
      () =>
        new Promise<void>((resolveClose) => {
          loopbackServer.close(() => resolveClose());
        }),
    );
    const loopbackAddr = loopbackServer.address();
    assert.ok(loopbackAddr && typeof loopbackAddr !== 'string');
    const loopbackPreviewUrl = `http://127.0.0.1:${loopbackAddr.port}/`;

    const daemon = await spawnIsolatedPierServe({
      repoRoot,
      stateDir,
      homeDir,
      projectDir,
      runtimeConfig,
    });
    t.after(async () => {
      await daemon.stopGracefully(8_000).catch(() => undefined);
    });

    const api = new PierClient({ baseUrl: daemon.baseUrl, token: daemon.token });

    let leadSessionId = '';
    let workerSessionId = '';
    await waitForCondition(
      async () => {
        const listed = await api.list();
        const lead = listed.sessions.find((s) => s.nativeId === 'journey-lead');
        const worker = listed.sessions.find((s) => s.nativeId === 'journey-worker');
        if (lead && worker) {
          leadSessionId = lead.id;
          workerSessionId = worker.id;
          return true;
        }
        return false;
      },
      'all-12-plugins fixture sessions discovered',
      20_000,
    );

    const catalogIds = sortedUnique(Object.keys(bundledPluginDisplay));

    // Dimension A: Real functional roundtrips for all 12 official plugins
    const functional = await runAllPluginsFunctionalProbes({
      baseUrl: daemon.baseUrl,
      token: daemon.token,
      api,
      projectDir,
      leadSessionId,
      workerSessionId,
      loopbackPreviewUrl,
    });
    assert.deepEqual(
      sortedUnique(functional.verifiedPluginIds),
      catalogIds,
      'Dimension A must verify all 12 official plugins',
    );

    // Dimension B: Playwright real Web UI across light/dark & desktop/mobile
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());
    const uiVerified = await runAllPluginsWebUiMatrix({
      browser,
      baseUrl: daemon.baseUrl,
      token: daemon.token,
      leadSessionId,
      matterTitle: functional.matterTitle,
    });
    assert.deepEqual(
      sortedUnique(uiVerified),
      catalogIds,
      'Dimension B must verify all 12 official plugins in Playwright Web UI',
    );

    // Dimension C: Read-only Share Guest 403 security boundary across all 12 official plugins
    const share = await api.createSessionShare(leadSessionId, {
      password: 'rc-all12-readonly-pass',
      mode: 'read-only',
      ttlHours: 12,
    });
    const anonClient = new PierClient({ baseUrl: daemon.baseUrl });
    const guestAuth = await anonClient.loginShare(share.id, 'rc-all12-readonly-pass');
    assert.equal(guestAuth.mode, 'read-only');

    const share403Verified = await runAllPluginsShare403Matrix(
      daemon.baseUrl,
      guestAuth.token,
      leadSessionId,
    );
    assert.deepEqual(
      sortedUnique(share403Verified),
      catalogIds,
      'Dimension C must assert 403 for all 12 official plugins',
    );

    // Graceful shutdown check: zero lingering daemon process
    const pid = daemon.pid;
    const stopRes = await daemon.stopGracefully(10_000);
    assert.ok(stopRes.elapsedMs < 10_000, 'daemon must stop cleanly');
    assert.equal(isPidAlive(pid), false, 'daemon PID must not linger after shutdown');
    assert.equal(
      daemon.stderrErrorCount(),
      0,
      `unexpected daemon stderr errors:\n${daemon.stderr().slice(-2000)}`,
    );
  },
);

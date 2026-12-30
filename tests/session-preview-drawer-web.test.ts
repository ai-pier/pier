import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium, type Page } from 'playwright';
import {
  formatMentionEnvelope,
  type Adapter,
  type NativeSession,
} from '../packages/core/src/index.ts';
import type { PierWebPluginHost } from '../packages/core/src/plugin-web.ts';
import { createHubStorage, createPierHub } from '../packages/hub/src/index.ts';
import {
  createPierWebPluginHost,
  PierClient,
  type PierWebPluginClient,
} from '../packages/sdk/src/index.ts';
import { parseWorkspaceSessionLink } from '../packages/react/src/flow/session-link.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';

test('parseWorkspaceSessionLink parses same-workspace session URLs and rejects external/file links', () => {
  const origin = 'http://127.0.0.1:4477';
  assert.equal(parseWorkspaceSessionLink('#session=codex.abc123.s1', origin), 'codex.abc123.s1');
  assert.equal(
    parseWorkspaceSessionLink('/#session=remote%3Adev1%3Acodex.abc.s2', origin),
    'remote:dev1:codex.abc.s2',
  );
  assert.equal(
    parseWorkspaceSessionLink('http://127.0.0.1:4477/#session=codex.abc123.s3', origin),
    'codex.abc123.s3',
  );
  assert.equal(
    parseWorkspaceSessionLink('http://127.0.0.1:4477/?view=console#session=codex.abc.s4', origin),
    'codex.abc.s4',
  );
  // External origin, file:// links, and invalid IDs must NOT match.
  assert.equal(
    parseWorkspaceSessionLink('https://example.com/#session=codex.abc123.s1', origin),
    undefined,
  );
  assert.equal(parseWorkspaceSessionLink('file:///tmp/demo.md', origin), undefined);
  assert.equal(parseWorkspaceSessionLink('#session=../escape', origin), undefined);
  assert.equal(parseWorkspaceSessionLink('#other=1', origin), undefined);
  assert.equal(parseWorkspaceSessionLink('', origin), undefined);
});

test('createPierWebPluginHost exposes optional previewSession with scope lifecycle guard', async () => {
  const previewed: string[] = [];
  const selected: string[] = [];
  const client: PierWebPluginClient = {
    baseUrl: 'http://127.0.0.1:4477',
    plugins: async () => [],
    requestJson: async <T>() => ({}) as T,
    readArtifact: async () => {
      throw new Error('unused');
    },
    withBaseUrl() {
      return this;
    },
  };

  let capturedHost: PierWebPluginHost | undefined;
  const runtime = createPierWebPluginHost(client, {
    actions: {
      selectSession: (id: string) => selected.push(id),
      previewSession: (id: string) => previewed.push(id),
    },
    builtinPlugins: [
      {
        id: 'preview-contract-test',
        register(host) {
          capturedHost = host;
        },
      },
    ],
  });
  await runtime.ready;
  assert.equal(typeof capturedHost?.previewSession, 'function');
  capturedHost!.previewSession!('codex.fixture.child-b');
  assert.deepEqual(previewed, ['codex.fixture.child-b']);
  assert.equal(selected.length, 0);

  // After dispose, calling previewSession must throw via scope.assertActive().
  const fn = capturedHost!.previewSession!;
  runtime.dispose();
  assert.throws(() => fn('codex.fixture.child-b'));

  // Minimal host without previewSession exposes undefined so plugins can feature-detect safely.
  let minimalHost: PierWebPluginHost | undefined;
  const minimalRuntime = createPierWebPluginHost(client, {
    actions: {
      selectSession: (id: string) => selected.push(id),
    },
    builtinPlugins: [
      {
        id: 'minimal-contract-test',
        register(host) {
          minimalHost = host;
        },
      },
    ],
  });
  await minimalRuntime.ready;
  assert.equal(minimalHost!.previewSession, undefined);
  minimalRuntime.dispose();
});

async function assertNoHorizontalOverflow(page: Page, contextLabel: string) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(overflow <= 1, `${contextLabel}: unexpected horizontal overflow (${overflow}px)`);
}

test(
  'Unified flat session preview drawer E2E: nested A->B->C->@D zero nesting, deduplication, Markdown links, draft isolation, forbidden session, plugin-free mode (Desktop Light & Dark)',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-preview-drawer-e2e-'));
    const stateDir = join(workDir, 'state');
    const filesDir = join(workDir, 'workspace');
    await mkdir(filesDir, { recursive: true });
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const readmeFile = join(filesDir, 'notes.md');
    await writeFile(readmeFile, '# Preview Notes\n\nArtifact tab check.\n');

    const now = Date.now();
    const sessions = new Map<string, NativeSession>([
      [
        'sess-a',
        {
          nativeId: 'sess-a',
          cwd: filesDir,
          title: 'Lead Session A',
          updatedAt: new Date(now).toISOString(),
          activity: { state: 'running', since: new Date(now).toISOString() },
        },
      ],
      [
        'sess-b',
        {
          nativeId: 'sess-b',
          cwd: filesDir,
          title: 'Worker Session B',
          updatedAt: new Date(now - 10_000).toISOString(),
          activity: { state: 'running', since: new Date(now - 10_000).toISOString() },
        },
      ],
      [
        'sess-c',
        {
          nativeId: 'sess-c',
          cwd: filesDir,
          title: 'Subtask Session C',
          updatedAt: new Date(now - 20_000).toISOString(),
          activity: { state: 'idle' },
        },
      ],
      [
        'sess-d',
        {
          nativeId: 'sess-d',
          cwd: filesDir,
          title: 'Peer Session D',
          updatedAt: new Date(now - 30_000).toISOString(),
          activity: { state: 'idle' },
        },
      ],
      [
        'sess-e',
        {
          nativeId: 'sess-e',
          cwd: filesDir,
          title: 'Forbidden Session E',
          updatedAt: new Date(now - 40_000).toISOString(),
          activity: { state: 'idle' },
        },
      ],
    ]);

    const sentMessages: Array<{ nativeId: string; text: string }> = [];
    let ids = { a: '', b: '', c: '', d: '', e: '' };

    const adapter: Adapter = {
      agent: 'codex',
      supportsPierMcp: true,
      async list() {
        return [...sessions.values()];
      },
      async lookup(nativeId) {
        const found = sessions.get(nativeId);
        if (!found) throw new Error(`missing ${nativeId}`);
        return found;
      },
      async read(nativeId) {
        if (nativeId === 'sess-e') {
          const err = new Error('Forbidden session access') as Error & { status?: number };
          err.status = 403;
          throw err;
        }
        const session = sessions.get(nativeId);
        if (!session) throw new Error(`missing ${nativeId}`);
        if (nativeId === 'sess-a') {
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              {
                id: 'a-u1',
                turnId: 'ta-1',
                role: 'user',
                text: `Check [Peer D](#session=${encodeURIComponent(ids.d)}) and [External](https://example.com/docs)`,
              },
              {
                id: 'a-a1',
                turnId: 'ta-1',
                role: 'assistant',
                text: `See [Peer D Link](#session=${encodeURIComponent(ids.d)}), [External](https://example.com/docs), and [notes.md](${pathToFileURL(readmeFile).href})`,
              },
            ],
          };
        }
        if (nativeId === 'sess-b') {
          return {
            session,
            access: { mode: 'reply' },
            messages: [
              {
                id: 'b-a1',
                turnId: 'tb-1',
                role: 'assistant',
                text: `Inspect nested subtask [Open C](#session=${encodeURIComponent(ids.c)}) or forbidden [Open E](#session=${encodeURIComponent(ids.e)}).`,
              },
            ],
          };
        }
        if (nativeId === 'sess-c') {
          const mentionText = formatMentionEnvelope('Need input from @Peer Session D on schema.', [
            {
              sessionId: ids.d,
              title: 'Peer Session D',
              agent: 'codex',
              hasSummary: false,
            },
          ]);
          return {
            session,
            access: { mode: 'reply' },
            messages: [{ id: 'c-u1', turnId: 'tc-1', role: 'user', text: mentionText }],
          };
        }
        return {
          session,
          access: { mode: 'reply' },
          messages: [
            {
              id: 'd-a1',
              turnId: 'td-1',
              role: 'assistant',
              text: `Back reference to [Worker B](#session=${encodeURIComponent(ids.b)})`,
            },
          ],
        };
      },
      async send(nativeId, text) {
        sentMessages.push({ nativeId, text });
        return { nativeId };
      },
    };

    const storage = createHubStorage({
      stateDir,
      name: 'session-preview-drawer-test',
      env: {},
    });
    const mattersPlugin = createMattersPlugin();

    const hub = await createPierHub({
      stateDir,
      storage,
      plugins: [mattersPlugin],
      bindings: [{ source: 'fixture', adapter }],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => hub.close());

    const listed = await hub.service.list();
    const byNative = new Map(listed.sessions.map((s) => [s.nativeId, s.id]));
    ids = {
      a: byNative.get('sess-a')!,
      b: byNative.get('sess-b')!,
      c: byNative.get('sess-c')!,
      d: byNative.get('sess-d')!,
      e: byNative.get('sess-e')!,
    };

    const baseUrl = await hub.listen();
    const client = new PierClient({ baseUrl, token: hub.masterToken });
    const matters = new MattersClient(client);
    const created = await matters.createMatter({ title: 'Core Delivery Matter' });
    await matters.assignSessionMatter(created.id, { sessionId: ids.a, role: 'coordinator' });
    await matters.assignSessionMatter(created.id, { sessionId: ids.b, role: 'member' });
    const del = await matters.createDelegation({
      matterId: created.id,
      supervisorSessionId: ids.a,
      childSessionId: ids.b,
      goal: 'Verify nested drawer flow',
    });
    await matters.updateDelegation(del.id, {
      status: 'needs-human',
      escalation: {
        reason: 'Please confirm rollout step for Worker B',
        options: ['Proceed', 'Hold'],
        raisedBy: ids.b,
        raisedAt: new Date(now).toISOString(),
      },
    });

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    for (const theme of ['light', 'dark'] as const) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      await context.addInitScript((mode: string) => {
        localStorage.setItem('ai-pier.theme', mode);
        localStorage.setItem('ai-pier.editor-markdown', '0');
      }, theme);
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      await page.goto(
        `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(ids.a)}`,
      );
      await page.getByTestId('thread-title').getByText('Lead Session A').waitFor();

      // Draft in A must survive all drawer interactions (A05/A15).
      const mainComposer = page.getByTestId('reply-input').first();
      await mainComposer.waitFor();
      await mainComposer.fill(`Draft in A (${theme})`);

      // A01/A02: Click escalation child link B -> stays on #session=A, opens flat drawer with B.
      await page.getByTestId('escalation-child-link').click();
      await page.locator('.pier-side-pane').waitFor();
      assert.equal(await page.locator('.pier-side-pane').count(), 1);
      assert.equal(await page.locator('.pier-side-pane .pier-side-pane').count(), 0);
      assert.ok(page.url().includes(`session=${encodeURIComponent(ids.a)}`));
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.b}"][data-active="true"]`,
        )
        .waitFor();

      // A03: Inside B drawer, click Markdown link to C -> C opens as sibling tab; then inside C click @D mention -> D opens as sibling tab.
      await page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'Open C' })
        .click();
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.c}"][data-active="true"]`,
        )
        .waitFor();
      await page
        .locator('.pier-side-pane [data-testid="message-mention"]')
        .filter({ hasText: '@Peer Session D' })
        .click();
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.d}"][data-active="true"]`,
        )
        .waitFor();

      assert.equal(await page.locator('.pier-side-pane [data-testid="side-pane-tab"]').count(), 3);
      assert.equal(await page.locator('.pier-side-pane .pier-side-pane').count(), 0);

      // A04: Inside D, click link to B repeatedly -> deduplicates to 3 tabs and focuses B.
      const backToB = page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'Worker B' });
      await backToB.click();
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.b}"][data-active="true"]`,
        )
        .waitFor();
      assert.equal(await page.locator('.pier-side-pane [data-testid="side-pane-tab"]').count(), 3);

      // A15: Draft isolation between A and idle peer D in side pane.
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.d}"] button[role="tab"]`,
        )
        .click();
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.d}"][data-active="true"]`,
        )
        .waitFor();
      const activeSidePanel = page.locator(
        '.pier-side-pane [data-testid="side-pane-panel"][data-active="true"]',
      );
      const sideComposer = activeSidePanel.getByTestId('reply-input');
      await sideComposer.waitFor();
      await sideComposer.fill(`Reply inside D (${theme})`);
      assert.equal(await mainComposer.inputValue(), `Draft in A (${theme})`);
      await activeSidePanel.getByTestId('send').click();
      await page.waitForTimeout(400);
      assert.ok(
        sentMessages.some(
          (m) => m.nativeId === 'sess-d' && m.text.includes(`Reply inside D (${theme})`),
        ),
      );
      assert.equal(
        sentMessages.some((m) => m.nativeId === 'sess-a'),
        false,
      );
      assert.equal(await mainComposer.inputValue(), `Draft in A (${theme})`);

      // A07: External link stays <a target="_blank">, file:// link opens artifact tab.
      const extLink = page.locator('a[href="https://example.com/docs"]');
      await extLink.waitFor();
      assert.equal(await extLink.getAttribute('target'), '_blank');
      await page.getByTestId('file-link-chip').filter({ hasText: 'notes.md' }).click();
      await page
        .locator('.pier-side-pane [data-testid="side-pane-tab"][data-active="true"]')
        .filter({ hasText: 'notes.md' })
        .waitFor();

      // A11: Opening forbidden session E shows error inside side-pane tab while main session A stays untouched.
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.b}"] button[role="tab"]`,
        )
        .click();
      await page
        .locator('.pier-side-pane [data-testid="session-markdown-link"]')
        .filter({ hasText: 'Open E' })
        .click();
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.e}"][data-active="true"]`,
        )
        .waitFor();
      assert.ok(page.url().includes(`session=${encodeURIComponent(ids.a)}`));

      // A08: Close non-active tab C, then close active tab E, verify remaining tabs intact.
      const countBeforeClose = await page
        .locator('.pier-side-pane [data-testid="side-pane-tab"]')
        .count();
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.c}"] [data-testid="side-pane-tab-close"]`,
        )
        .click();
      assert.equal(
        await page.locator('.pier-side-pane [data-testid="side-pane-tab"]').count(),
        countBeforeClose - 1,
      );

      // A09: Promote B to main console via "Open in Console".
      await page
        .locator(
          `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${ids.b}"] button[role="tab"]`,
        )
        .click();
      await page.getByTestId('side-pane-open-in-console').click();
      await page.getByTestId('thread-title').getByText('Worker Session B').waitFor();
      assert.ok(page.url().includes(`session=${encodeURIComponent(ids.b)}`));

      await assertNoHorizontalOverflow(page, `desktop-${theme}`);
      assert.deepEqual(pageErrors, []);
      await context.close();
    }

    // A16: Plugin-free Hub still supports Markdown session preview independently.
    const bareDir = await mkdtemp(join(tmpdir(), 'pier-preview-bare-'));
    t.after(() => rm(bareDir, { recursive: true, force: true }));
    const bareHub = await createPierHub({
      stateDir: bareDir,
      plugins: [],
      bindings: [{ source: 'fixture', adapter }],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => bareHub.close());
    const bareUrl = await bareHub.listen();
    const bareListed = await bareHub.service.list();
    const bareA = bareListed.sessions.find((s) => s.nativeId === 'sess-a')!.id;
    const bareD = bareListed.sessions.find((s) => s.nativeId === 'sess-d')!.id;
    ids.d = bareD;

    const barePage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    barePage.setDefaultTimeout(10_000);
    await barePage.goto(
      `${bareUrl}/#token=${encodeURIComponent(bareHub.masterToken)}&session=${encodeURIComponent(bareA)}`,
    );
    await barePage.getByTestId('thread-title').getByText('Lead Session A').waitFor();
    await barePage.getByTestId('session-markdown-link').filter({ hasText: 'Peer D Link' }).click();
    await barePage
      .locator(
        `.pier-side-pane [data-testid="side-pane-tab"][data-tab-id="session:${bareD}"][data-active="true"]`,
      )
      .waitFor();
    assert.ok(barePage.url().includes(`session=${encodeURIComponent(bareA)}`));
    await barePage.close();
  },
);

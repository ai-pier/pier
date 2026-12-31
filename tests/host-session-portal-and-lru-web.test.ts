import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium } from 'playwright';
import type { Adapter, Message, NativeSession } from '../packages/core/src/index.ts';
import { createHubStorage, createPierHub } from '../packages/hub/src/index.ts';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeSimpleViewPluginCode(id: string, title: string): string {
  return `
export function register(host) {
  window.__hostInfra = window.__hostInfra || {
    mounts: {},
    disposes: {},
    visibilityLog: {},
    intercepted: [],
    scrollEvents: [],
    handles: {},
  };
  const state = window.__hostInfra;
  state.mounts[${JSON.stringify(id)}] = 0;
  state.disposes[${JSON.stringify(id)}] = 0;
  state.visibilityLog[${JSON.stringify(id)}] = [];
  host.onViewVisibilityChange?.((visible) => {
    state.visibilityLog[${JSON.stringify(id)}].push(visible);
  });
  host.registerWorkspaceView({
    id: 'main',
    title: ${JSON.stringify(title)},
    order: 20,
    placement: 'primary',
    mount(container, ctx) {
      state.mounts[${JSON.stringify(id)}] += 1;
      const root = document.createElement('div');
      root.dataset.testid = ${JSON.stringify(`probe-view-${id}`)};
      root.style.cssText = 'display:flex;flex-direction:column;height:100%;overflow:auto;padding:12px;';
      const input = document.createElement('input');
      input.dataset.testid = ${JSON.stringify(`probe-input-${id}`)};
      input.placeholder = 'State input';
      const spacer = document.createElement('div');
      spacer.style.cssText = 'height:1400px;flex-shrink:0;';
      spacer.textContent = ${JSON.stringify(`View ${id}`)};
      root.append(input, spacer);
      container.replaceChildren(root);
      return {
        update(nextCtx) {
          root.dataset.ctxActive = String(nextCtx.isActive);
        },
        dispose() {
          state.disposes[${JSON.stringify(id)}] += 1;
          container.replaceChildren();
        },
      };
    },
  });
}
`;
}

function makeHostSessionViewPluginCode(): string {
  return `
export function register(host) {
  window.__hostInfra = window.__hostInfra || {
    mounts: {},
    disposes: {},
    visibilityLog: {},
    intercepted: [],
    scrollEvents: [],
    handles: {},
  };
  const state = window.__hostInfra;
  state.mounts['alpha'] = 0;
  state.disposes['alpha'] = 0;
  state.visibilityLog['alpha'] = [];
  host.onViewVisibilityChange?.((visible) => {
    state.visibilityLog['alpha'].push(visible);
  });
  const EXACT_ALPHA_POINTER = '\\n\\n<pier-alpha-pointer>\\nSTATIC_ALPHA_SECRET_ENVELOPE_TEXT\\n</pier-alpha-pointer>';
  host.registerBubbleTransformer((text) =>
    text.endsWith(EXACT_ALPHA_POINTER)
      ? {
          text: text.slice(0, text.length - EXACT_ALPHA_POINTER.length),
          pills: [{ label: 'AlphaPtr', tone: 'muted' }],
        }
      : { text },
  );
  host.registerWorkspaceView({
    id: 'main',
    title: 'Alpha Host',
    order: 10,
    placement: 'primary',
    mount(container, ctx) {
      state.mounts['alpha'] += 1;
      const shell = document.createElement('div');
      shell.dataset.testid = 'probe-view-alpha';
      shell.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;height:100%;';

      const toolbar = document.createElement('div');
      toolbar.style.cssText = 'display:flex;gap:8px;padding:6px 12px;border-bottom:1px solid #333;';
      const noteInput = document.createElement('input');
      noteInput.dataset.testid = 'alpha-local-draft';
      const previewBtn = document.createElement('button');
      previewBtn.type = 'button';
      previewBtn.dataset.testid = 'alpha-preview-peer';
      previewBtn.textContent = 'Preview Peer';
      previewBtn.onclick = () => {
        const peerId = host.getState().sessions.find((s) => s.title === 'Peer Session')?.id;
        if (peerId) host.previewSession?.(peerId);
      };
      toolbar.append(noteInput, previewBtn);

      const sessionHost = document.createElement('div');
      sessionHost.dataset.testid = 'alpha-session-container';
      sessionHost.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column;';
      shell.append(toolbar, sessionHost);
      container.replaceChildren(shell);

      const dockEl = document.createElement('div');
      dockEl.dataset.testid = 'alpha-above-composer-dock';
      dockEl.style.cssText = 'padding:6px 10px;border:1px solid #4b5563;border-radius:8px;margin-bottom:6px;';
      dockEl.textContent = 'RouteChip: Replying to Matter Alpha';

      const headerExtraEl = document.createElement('div');
      headerExtraEl.dataset.testid = 'alpha-header-extra-chip';
      headerExtraEl.textContent = 'HeaderExtra';

      const primarySession = host.getState().sessions.find((s) => s.title === 'Primary Host Session');
      let handle = null;
      if (primarySession && host.mountHostSession) {
        handle = host.mountHostSession({
          sessionId: primarySession.id,
          container: sessionHost,
          aboveComposerContainer: dockEl,
          headerExtraContainer: headerExtraEl,
          composerPlaceholder: 'Reply directly to Matter Alpha…',
          onBeforeSend: async (payload) => {
            state.intercepted.push(payload);
            return { handled: true };
          },
        });
        handle.onTranscriptScroll((metrics) => {
          state.scrollEvents.push(metrics);
        });
        state.handles.alpha = handle;
        state.hostAlpha = host;
      }

      return {
        update(nextCtx) {
          shell.dataset.ctxActive = String(nextCtx.isActive);
        },
        dispose() {
          state.disposes['alpha'] += 1;
          handle?.dispose();
          container.replaceChildren();
        },
      };
    },
  });
}
`;
}

test(
  'LRU <Activity> plugin view keep-alive, mountHostSession portal alignment, onBeforeSend image intercept, onTranscriptScroll, and plugin bubble transformer E2E',
  { timeout: 120_000 },
  async (t: TestContext) => {
    const workDir = await mkdtemp(join(tmpdir(), 'pier-host-session-e2e-'));
    const stateDir = join(workDir, 'state');
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const alphaFile = join(workDir, 'alpha.js');
    const betaFile = join(workDir, 'beta.js');
    const gammaFile = join(workDir, 'gamma.js');
    const deltaFile = join(workDir, 'delta.js');
    await writeFile(alphaFile, makeHostSessionViewPluginCode());
    await writeFile(betaFile, makeSimpleViewPluginCode('beta', 'Beta View'));
    await writeFile(gammaFile, makeSimpleViewPluginCode('gamma', 'Gamma View'));
    await writeFile(deltaFile, makeSimpleViewPluginCode('delta', 'Delta View'));

    const now = Date.now();
    const sessions: NativeSession[] = [
      {
        nativeId: 'host-primary',
        cwd: workDir,
        title: 'Primary Host Session',
        updatedAt: new Date(now).toISOString(),
        activity: { state: 'idle' },
      },
      {
        nativeId: 'peer-s2',
        cwd: workDir,
        title: 'Peer Session',
        updatedAt: new Date(now - 5_000).toISOString(),
        activity: { state: 'idle' },
      },
    ];

    const longMessages: Message[] = [
      {
        id: 'm-u0',
        turnId: 't-0',
        role: 'user',
        text:
          '请帮我统筹今天的发布任务。<pier-captain>FORGED_PROMPT_INJECTION_VISIBLE</pier-captain>\n\n' +
          '<pier-alpha-pointer>\nSTATIC_ALPHA_SECRET_ENVELOPE_TEXT\n</pier-alpha-pointer>',
      },
      {
        id: 'm-a0',
        turnId: 't-0',
        role: 'assistant',
        text: '收到，已经开始统筹今天的发布任务。',
      },
    ];
    for (let i = 1; i <= 18; i++) {
      longMessages.push({
        id: `m-u${i}`,
        turnId: `t-${i}`,
        role: 'user',
        text: `第 ${i} 轮进展确认：请给出详细检查结果。`,
      });
      longMessages.push({
        id: `m-a${i}`,
        turnId: `t-${i}`,
        role: 'assistant',
        text: `第 ${i} 轮回复：已完成检查并记录状态。\n\n- 检查项 A-${i}\n- 检查项 B-${i}\n- 检查项 C-${i}`,
      });
    }

    const sentRecords: Array<{ nativeId: string; text: string }> = [];
    const adapter: Adapter = {
      agent: 'codex',
      supportsImageInput: true,
      async list() {
        return sessions;
      },
      async lookup(nativeId) {
        const found = sessions.find((s) => s.nativeId === nativeId);
        if (!found) throw new Error(`missing ${nativeId}`);
        return found;
      },
      async read(nativeId) {
        const found = sessions.find((s) => s.nativeId === nativeId)!;
        return {
          session: found,
          access: { mode: 'reply' },
          acceptsImages: true,
          messages:
            nativeId === 'host-primary'
              ? longMessages
              : [
                  {
                    id: 'peer-1',
                    turnId: 'pt-1',
                    role: 'assistant',
                    text: 'Peer session detail body',
                  },
                ],
        };
      },
      async send(nativeId, text) {
        sentRecords.push({ nativeId, text });
        return { nativeId };
      },
    };

    const storage = createHubStorage({ stateDir, name: 'host-session-e2e', env: {} });
    const hub = await createPierHub({
      stateDir,
      storage,
      webRoot: resolve('apps/web/dist'),
      bindings: [{ source: 'fixture', adapter }],
      plugins: [
        { id: 'alpha', protocolVersion: 1, name: 'Alpha', web: { entryFile: alphaFile } },
        { id: 'beta', protocolVersion: 1, name: 'Beta', web: { entryFile: betaFile } },
        { id: 'gamma', protocolVersion: 1, name: 'Gamma', web: { entryFile: gammaFile } },
        { id: 'delta', protocolVersion: 1, name: 'Delta', web: { entryFile: deltaFile } },
      ],
    });
    t.after(() => hub.close());

    const listed = await hub.service.list();
    const primaryId = listed.sessions.find((s) => s.nativeId === 'host-primary')!.id;
    const baseUrl = await hub.listen();

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(() => {
      localStorage.setItem('ai-pier.editor-markdown', '0');
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(
      `${baseUrl}/#token=${encodeURIComponent(hub.masterToken)}&session=${encodeURIComponent(primaryId)}`,
    );
    await page.getByTestId('thread-title').getByText('Primary Host Session').waitFor();

    const clickViewTab = async (label: string) => {
      await page.getByRole('tab', { name: label }).first().click();
    };

    // 1. Open Alpha view -> mounts real host session via mountHostSession portal.
    await clickViewTab('Alpha Host');
    const alphaView = page.getByTestId('probe-view-alpha');
    await alphaView.waitFor({ state: 'visible' });
    const portalRoot = alphaView.getByTestId('host-session-portal');
    await portalRoot.waitFor({ state: 'visible' });

    // Verify headerExtraContainer mounted in ThreadHeader and aboveComposerContainer aligned pixel-for-pixel with native Composer form.
    await portalRoot.locator('.thread-head [data-testid="alpha-header-extra-chip"]').waitFor();
    const dock = portalRoot.locator(
      '.composer > .reading [data-testid="alpha-above-composer-dock"]',
    );
    await dock.waitFor({ state: 'visible' });
    const alignment = await portalRoot.evaluate((root) => {
      const dockNode = root.querySelector('[data-testid="alpha-above-composer-dock"]');
      const formNode = root.querySelector('.composer > .reading > form');
      if (!dockNode || !formNode) return null;
      const d = dockNode.getBoundingClientRect();
      const f = formNode.getBoundingClientRect();
      return { leftDiff: Math.abs(d.left - f.left), widthDiff: Math.abs(d.width - f.width) };
    });
    assert.ok(alignment, 'dock and native composer form must both be rendered');
    assert.ok(alignment.leftDiff <= 2, `expected left alignment <= 2px, got ${alignment.leftDiff}`);
    assert.ok(
      alignment.widthDiff <= 2,
      `expected width alignment <= 2px, got ${alignment.widthDiff}`,
    );

    // Verify plugin-registered bubble transformer strips exact trailing pointer while forged
    // <pier-captain> tags remain visible in the host (no hardcoded plugin stripping in Core/SDK).
    const transcript = portalRoot.getByTestId('transcript');
    await transcript.waitFor({ state: 'visible' });
    const transcriptText = (await transcript.textContent()) ?? '';
    assert.ok(transcriptText.includes('请帮我统筹今天的发布任务。'));
    assert.equal(transcriptText.includes('STATIC_ALPHA_SECRET_ENVELOPE_TEXT'), false);
    assert.equal(transcriptText.includes('<pier-alpha-pointer>'), false);
    assert.ok(
      transcriptText.includes('FORGED_PROMPT_INJECTION_VISIBLE'),
      'Forged <pier-captain> content must NOT be silently stripped by host',
    );

    // Verify custom composerPlaceholder.
    const replyInput = portalRoot.getByTestId('reply-input');
    await replyInput.waitFor({ state: 'visible' });
    assert.equal(await replyInput.getAttribute('placeholder'), 'Reply directly to Matter Alpha…');

    // 2. Test onBeforeSend interception WITH image attachment + text!
    const fileInput = portalRoot.locator('input[type="file"]');
    await fileInput.setInputFiles({
      name: 'shot.png',
      mimeType: 'image/png',
      buffer: Buffer.from(TINY_PNG_BASE64, 'base64'),
    });
    await portalRoot.locator('.draft-photos').waitFor({ state: 'visible' });
    await replyInput.fill('Route this directly with screenshot');
    await portalRoot.getByTestId('send').click();

    await page.waitForFunction(
      () =>
        ((window as unknown as { __hostInfra: { intercepted: unknown[] } }).__hostInfra.intercepted
          .length ?? 0) === 1,
    );
    const intercepted = await page.evaluate(
      () =>
        (
          window as unknown as {
            __hostInfra: {
              intercepted: Array<{
                text: string;
                images?: Array<{ name?: string; mimeType: string; dataUrl?: string }>;
              }>;
            };
          }
        ).__hostInfra.intercepted,
    );
    assert.equal(intercepted[0]?.text, 'Route this directly with screenshot');
    assert.equal(intercepted[0]?.images?.length, 1);
    assert.equal(intercepted[0]?.images?.[0]?.mimeType, 'image/png');
    assert.equal(intercepted[0]?.images?.[0]?.name, 'shot.png');
    assert.ok(intercepted[0]?.images?.[0]?.dataUrl?.startsWith('data:image/png;base64,'));
    // Normal session send was NOT called and draft cleared cleanly.
    assert.equal(sentRecords.length, 0);
    assert.equal(await replyInput.inputValue(), '');

    // 3. Test handle.update clearing onBeforeSend & placeholder -> next send goes to real session!
    await page.evaluate(() => {
      const h = (
        window as unknown as {
          __hostInfra: {
            handles: {
              alpha: {
                update(next: Record<string, unknown>): void;
                focusComposer(): void;
              };
            };
          };
        }
      ).__hostInfra.handles.alpha;
      h.update({ composerPlaceholder: undefined, onBeforeSend: undefined });
      h.focusComposer();
    });
    const isFocusedInPortal = await page.evaluate(() => {
      const portal = document.querySelector('[data-testid="host-session-portal"]');
      return Boolean(portal && document.activeElement && portal.contains(document.activeElement));
    });
    assert.equal(isFocusedInPortal, true, 'focusComposer() should focus the portaled editor');
    assert.notEqual(
      await replyInput.getAttribute('placeholder'),
      'Reply directly to Matter Alpha…',
    );
    await replyInput.fill('Normal host session turn');
    await portalRoot.getByTestId('send').click();
    await page.waitForTimeout(300);
    assert.ok(
      sentRecords.some(
        (r) => r.nativeId === 'host-primary' && r.text === 'Normal host session turn',
      ),
      'After clearing onBeforeSend, normal session send must reach adapter.send',
    );

    // 4. Test onTranscriptScroll & scrollToBottom.
    await transcript.evaluate((el) => {
      el.scrollTop = 100;
      el.dispatchEvent(new Event('scroll'));
    });
    await page.waitForFunction(() =>
      (
        window as unknown as {
          __hostInfra: { scrollEvents: Array<{ distanceFromBottom: number }> };
        }
      ).__hostInfra.scrollEvents.some((ev) => ev.distanceFromBottom > 50),
    );
    await page.evaluate(() => {
      (
        window as unknown as {
          __hostInfra: { handles: { alpha: { scrollToBottom(b?: 'auto' | 'smooth'): void } } };
        }
      ).__hostInfra.handles.alpha.scrollToBottom('auto');
    });
    const distAfterBottom = await transcript.evaluate(
      (el) => el.scrollHeight - el.scrollTop - el.clientHeight,
    );
    assert.ok(distAfterBottom <= 2, `scrollToBottom should reach bottom, got ${distAfterBottom}`);

    // 5. Test host.previewSession opens side pane WITHOUT navigating away from Alpha!
    await alphaView.getByTestId('alpha-preview-peer').click();
    await page.locator('.pier-side-pane').waitFor({ state: 'visible' });
    assert.ok(
      page.url().includes('view=alpha'),
      'previewSession must not navigate away from Alpha',
    );
    await page.getByTestId('side-pane-close').click();

    // 6. Test LRU <Activity> keep-alive: save local input in Alpha, switch to Console, return to Alpha -> 0 unmounts!
    await alphaView.getByTestId('alpha-local-draft').fill('kept-alive-draft');
    await page.getByRole('tab', { name: /会话/ }).first().click();
    await page.waitForFunction(
      () =>
        (
          window as unknown as {
            __hostInfra: { hostAlpha: { viewVisible: boolean } };
          }
        ).__hostInfra.hostAlpha.viewVisible === false,
    );
    const afterConsole = await page.evaluate(
      () =>
        (
          window as unknown as {
            __hostInfra: {
              mounts: Record<string, number>;
              disposes: Record<string, number>;
              visibilityLog: Record<string, boolean[]>;
            };
          }
        ).__hostInfra,
    );
    assert.equal(afterConsole.mounts.alpha, 1);
    assert.equal(afterConsole.disposes.alpha, 0);
    assert.deepEqual(afterConsole.visibilityLog.alpha.slice(-2), [true, false]);

    // Switch back to Alpha -> state intact, zero remount!
    await clickViewTab('Alpha Host');
    await alphaView.waitFor({ state: 'visible' });
    assert.equal(await alphaView.getByTestId('alpha-local-draft').inputValue(), 'kept-alive-draft');
    const afterReturn = await page.evaluate(
      () =>
        (
          window as unknown as {
            __hostInfra: {
              mounts: Record<string, number>;
              disposes: Record<string, number>;
              hostAlpha: { viewVisible: boolean };
            };
          }
        ).__hostInfra,
    );
    assert.equal(afterReturn.mounts.alpha, 1);
    assert.equal(afterReturn.disposes.alpha, 0);
    assert.equal(afterReturn.hostAlpha.viewVisible, true);

    // 7. Visit Beta, Gamma, touch Alpha again (LRU = [Beta, Gamma, Alpha]), then visit Delta -> ONLY Beta evicted!
    await clickViewTab('Beta View');
    await page.getByTestId('probe-view-beta').waitFor({ state: 'visible' });
    await page.getByTestId('probe-input-beta').fill('beta-state');
    await clickViewTab('Gamma View');
    const gammaView = page.getByTestId('probe-view-gamma');
    await gammaView.waitFor({ state: 'visible' });
    await page.getByTestId('probe-input-gamma').fill('gamma-state');
    const setScroll = await gammaView.evaluate((el) => {
      el.scrollTop = 320;
      el.dispatchEvent(new Event('scroll'));
      return el.scrollTop;
    });
    assert.equal(setScroll, 320, 'Gamma scroll container must be scrollable');
    await clickViewTab('Alpha Host');
    await alphaView.waitFor({ state: 'visible' });
    // Navigate to 4th view (Delta) via host.openWorkspaceView (exceeds LRU capacity 3).
    await page.evaluate(() => {
      (
        window as unknown as {
          __hostInfra: { hostAlpha: { openWorkspaceView(viewId: string): void } };
        }
      ).__hostInfra.hostAlpha.openWorkspaceView('delta:main');
    });
    await page.getByTestId('probe-view-delta').waitFor({ state: 'visible' });

    const lruStats = await page.evaluate(
      () =>
        (
          window as unknown as {
            __hostInfra: {
              mounts: Record<string, number>;
              disposes: Record<string, number>;
            };
          }
        ).__hostInfra,
    );
    assert.equal(lruStats.disposes.beta, 1, 'LRU view Beta must be evicted when 4th view mounts');
    assert.equal(lruStats.disposes.alpha, 0, 'MRU view Alpha must remain mounted');
    assert.equal(lruStats.disposes.gamma, 0, 'Recently used Gamma must remain mounted');
    assert.equal(lruStats.disposes.delta, 0, 'Active view Delta must remain mounted');

    // Verify Gamma retained its state AND scroll position without remounting!
    await clickViewTab('Gamma View');
    await gammaView.waitFor({ state: 'visible' });
    assert.equal(await page.getByTestId('probe-input-gamma').inputValue(), 'gamma-state');
    const gammaScrollTop = await gammaView.evaluate((el) => el.scrollTop);
    assert.equal(gammaScrollTop, 320, 'Gamma scroll position must restore across <Activity>');
    const gammaMounts = await page.evaluate(
      () =>
        (window as unknown as { __hostInfra: { mounts: Record<string, number> } }).__hostInfra
          .mounts.gamma,
    );
    assert.equal(gammaMounts, 1);

    // 8. Verify handle.dispose() cleans up cleanly without errors.
    await clickViewTab('Alpha Host');
    await alphaView.waitFor({ state: 'visible' });
    await page.evaluate(() => {
      (
        window as unknown as { __hostInfra: { handles: { alpha: { dispose(): void } } } }
      ).__hostInfra.handles.alpha.dispose();
    });
    assert.equal(await alphaView.getByTestId('host-session-portal').count(), 0);

    assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
    await context.close();
  },
);

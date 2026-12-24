import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium, type Page } from 'playwright';
import { createPierHub } from '../packages/hub/src/index.ts';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';

function tryMkfifo(fifoPath: string): boolean {
  if (process.platform === 'win32') return false;
  try {
    execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function assertNoDarkModeWhiteBars(page: Page, selectors: readonly string[]) {
  const offenders = await page.evaluate((sels) => {
    const bad: Array<{ selector: string; bg: string }> = [];
    for (const sel of sels) {
      const el = document.querySelector<HTMLElement>(sel);
      if (!el) continue;
      const bg = getComputedStyle(el).backgroundColor;
      const match = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/.exec(bg);
      if (!match) continue;
      const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
      const alpha = match[4] === undefined ? 1 : Number(match[4]);
      if (alpha > 0.1 && r > 220 && g > 220 && b > 220) {
        bad.push({ selector: sel, bg });
      }
    }
    return bad;
  }, selectors);
  assert.deepEqual(
    offenders,
    [],
    `unexpected bright white surface in dark mode: ${JSON.stringify(offenders)}`,
  );
}

test(
  'Artifact directory preview E2E: click directory file:// link, browse/filter/drill down/parent navigation, dark mode zero white bars & 390px mobile layout',
  { timeout: 90_000 },
  async (t: TestContext) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-dir-preview-e2e-'));
    const stateDir = join(root, 'state');
    const repoDir = join(root, 'agent-dialogue-github');
    const outsideDir = join(root, 'agent-dialogue-github-outside');
    const docsDir = join(repoDir, 'docs');
    const emptyDir = join(repoDir, 'empty-folder');
    const coreDir = join(repoDir, 'packages', 'core');
    const gitDir = join(repoDir, '.git');

    await Promise.all([
      mkdir(stateDir, { mode: 0o700 }),
      mkdir(docsDir, { recursive: true }),
      mkdir(emptyDir, { recursive: true }),
      mkdir(coreDir, { recursive: true }),
      mkdir(gitDir, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
    ]);
    t.after(() => rm(root, { recursive: true, force: true }));

    const readmeFile = join(repoDir, 'README.md');
    const indexTs = join(repoDir, 'index.ts');
    const guideMd = join(docsDir, 'guide.md');
    const engineTs = join(coreDir, 'engine.ts');
    const envFile = join(repoDir, '.env');
    const npmrcFile = join(repoDir, '.npmrc');
    const gitConfigFile = join(gitDir, 'config');
    const outsideLeakFile = join(outsideDir, 'leak.txt');
    const repoSymlink = join(root, 'repo-symlink');

    await Promise.all([
      writeFile(readmeFile, '# AI Pier Workspace\n\nDirectory preview root README.\n'),
      writeFile(indexTs, 'export const version = "1.0.0";\n'),
      writeFile(guideMd, '# Nested Guide\n\nSuccessfully previewed nested markdown artifact.\n'),
      writeFile(engineTs, 'export function runEngine() {\n  return "ready";\n}\n'),
      writeFile(envFile, 'TOP_SECRET=1\n'),
      writeFile(npmrcFile, '//registry/:_authToken=secret\n'),
      writeFile(gitConfigFile, '[remote "origin"]\nurl = https://secret@example.com/repo.git\n'),
      writeFile(outsideLeakFile, 'must never be visible\n'),
    ]);
    await Promise.all([
      symlink(outsideLeakFile, join(repoDir, 'escape-link.txt')),
      symlink(repoDir, repoSymlink),
      symlink(indexTs, join(repoDir, 'index-alias-a.ts')),
      symlink(indexTs, join(repoDir, 'index-alias-b.ts')),
    ]);
    tryMkfifo(join(repoDir, 'pipe.fifo'));

    const session: NativeSession = {
      nativeId: 'dir-e2e-1',
      cwd: repoDir,
      title: '目录预览验收会话',
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    };

    const adapter: Adapter = {
      agent: 'codex',
      async list() {
        return [session];
      },
      async lookup() {
        return session;
      },
      async read() {
        return {
          session,
          access: { mode: 'reply' },
          messages: [
            { id: 'u-1', turnId: 't-1', role: 'user', text: '把项目目录发给我看看' },
            {
              id: 'a-1',
              turnId: 't-1',
              role: 'assistant',
              text: [
                `仓库目录：[agent-dialogue-github](${pathToFileURL(repoDir).href})`,
                `软链别名：[repo-symlink](${pathToFileURL(repoSymlink).href})`,
                `文档子目录：[docs/](${pathToFileURL(docsDir).href}/)`,
              ].join('\n\n'),
            },
          ],
        };
      },
      async send() {
        return { nativeId: session.nativeId };
      },
    };

    const hub = await createPierHub({
      stateDir,
      bindings: [{ source: 'local-fixture', adapter }],
      webRoot: resolve('apps/web/dist'),
    });
    t.after(() => hub.close());
    const baseUrl = await hub.listen();

    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    });
    t.after(() => browser.close());

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    t.after(() => context.close());

    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const artifactRequests: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('request', (req) => {
      if (req.url().includes('/artifact?')) {
        artifactRequests.push(req.url());
      }
    });

    await page.addInitScript(() => {
      window.localStorage.setItem('ai-pier.theme', 'light');
    });

    await page.goto(baseUrl + '/#token=' + encodeURIComponent(hub.masterToken));
    await page.getByTestId('session-row').filter({ hasText: '目录预览验收会话' }).click();
    await page.getByTestId('thread-title').getByText('目录预览验收会话').waitFor();

    // 1. Verify chips render cleanly and trailing-slash directory link gets directory icon kind
    const repoChip = page
      .getByTestId('file-link-chip')
      .filter({ hasText: 'agent-dialogue-github' });
    const docsChip = page.getByTestId('file-link-chip').filter({ hasText: 'docs/' });
    await repoChip.waitFor();
    await docsChip.waitFor();
    assert.equal(await docsChip.getAttribute('data-file-kind'), 'directory');

    // 2. Click symlinked directory chip -> single artifact fetch (no duplicate canonical-path re-fetch!) & no duplicate-key warnings
    const reqCountBefore = artifactRequests.length;
    await page.getByTestId('file-link-chip').filter({ hasText: 'repo-symlink' }).click();
    const dirView = page.getByTestId('artifact-directory-view');
    await dirView.waitFor();
    await page.waitForTimeout(120);
    assert.equal(
      artifactRequests.length - reqCountBefore,
      1,
      `expected exactly 1 artifact request for symlinked directory, got: ${JSON.stringify(artifactRequests.slice(reqCountBefore))}`,
    );
    assert.equal(await page.getByTestId('artifact-error').count(), 0);
    assert.equal(await page.getByTestId('artifact-dir-parent').count(), 0);

    // 3. Verify sensitive files, escaping symlink & FIFO are hidden; directories come before files
    const entryNames = await page
      .getByTestId('artifact-dir-entry')
      .evaluateAll((els) =>
        els.map(
          (el) => `${el.getAttribute('data-entry-kind')}:${el.getAttribute('data-entry-name')}`,
        ),
      );
    assert.ok(entryNames.includes('directory:docs'));
    assert.ok(entryNames.includes('directory:empty-folder'));
    assert.ok(entryNames.includes('directory:packages'));
    assert.ok(entryNames.includes('file:README.md'));
    assert.ok(entryNames.includes('file:index.ts'));
    assert.ok(
      !entryNames.some(
        (n) =>
          n.endsWith(':.env') ||
          n.endsWith(':.npmrc') ||
          n.endsWith(':escape-link.txt') ||
          n.endsWith(':pipe.fifo'),
      ),
    );
    const firstFileIdx = entryNames.findIndex((n) => n.startsWith('file:'));
    const lastDirIdx = entryNames.findLastIndex((n) => n.startsWith('directory:'));
    assert.ok(
      lastDirIdx < firstFileIdx,
      `expected directories before files: ${entryNames.join(', ')}`,
    );

    // 4. Filter input narrows list and clear restores it
    const filterInput = page.getByTestId('artifact-dir-filter');
    await filterInput.fill('readme');
    assert.equal(await page.getByTestId('artifact-dir-entry').count(), 1);
    await page.getByTestId('artifact-dir-filter-clear').click();
    assert.ok((await page.getByTestId('artifact-dir-entry').count()) >= 5);

    // 5. Drill into subdirectory -> parent button + breadcrumbs appear -> open nested file
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'docs' }).click();
    await page.getByTestId('artifact-dir-parent').waitFor();
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'guide.md' }).click();
    const mdPreview = page.getByTestId('artifact-markdown-preview');
    await mdPreview.waitFor();
    assert.match(
      (await mdPreview.textContent()) ?? '',
      /Successfully previewed nested markdown artifact/,
    );

    // 6. Switch back to directory tab and return to parent directory
    await page.getByTestId('side-pane-tab').filter({ hasText: 'docs' }).click();
    await page.getByTestId('artifact-dir-parent').click();
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'empty-folder' }).waitFor();
    assert.equal(await page.getByTestId('artifact-dir-parent').count(), 0);

    // 7. Empty directory clean empty state + breadcrumb navigation back to root
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'empty-folder' }).click();
    await page.getByTestId('artifact-dir-empty').waitFor();
    await page
      .getByTestId('artifact-dir-crumb')
      .filter({ hasText: 'agent-dialogue-github' })
      .click();
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'packages' }).waitFor();

    // 7b. P2-3: Deep directory breadcrumbs (agent-dialogue-github / packages / core) survive switching to another tab and back
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'packages' }).click();
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'core' }).click();
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'engine.ts' }).waitFor();
    await page.getByTestId('side-pane-tab').filter({ hasText: 'guide.md' }).click();
    await page.getByTestId('artifact-markdown-preview').waitFor();
    await page.getByTestId('side-pane-tab').filter({ hasText: 'core' }).click();
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'engine.ts' }).waitFor();
    const preservedCrumbs = await page
      .getByTestId('artifact-dir-breadcrumbs')
      .locator('.pier-dir-crumb')
      .allTextContents();
    assert.deepEqual(preservedCrumbs, ['agent-dialogue-github', 'packages', 'core']);
    await page
      .getByTestId('artifact-dir-crumb')
      .filter({ hasText: 'agent-dialogue-github' })
      .click();
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'packages' }).waitFor();

    // 8. Dark mode on Desktop: zero white bars
    await page.evaluate(async () => {
      document.documentElement.dataset.theme = 'dark';
      await Promise.allSettled(document.getAnimations().map((anim) => anim.finished));
    });
    await assertNoDarkModeWhiteBars(page, [
      '[data-testid="pier-side-pane"]',
      '[data-testid="artifact-directory-view"]',
      '.pier-dir-header',
      '[data-testid="artifact-dir-filter"]',
      '.pier-dir-body',
      '[data-testid="artifact-dir-entry"]',
    ]);

    // 9. Mobile 390px viewport × Dark mode: drill into packages -> core -> engine.ts, zero overflow & zero white bars
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(
      () =>
        document.querySelector('[data-testid="pier-side-pane"]')?.getAttribute('data-mode') ===
        'drawer',
    );
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'packages' }).click();
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'core' }).click();
    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'engine.ts' }).waitFor();
    await page.evaluate(async () => {
      await Promise.allSettled(document.getAnimations().map((anim) => anim.finished));
    });

    const mobileMetrics = await page.evaluate(() => {
      const pane = document.querySelector<HTMLElement>('[data-testid="pier-side-pane"]');
      const dir = document.querySelector<HTMLElement>('[data-testid="artifact-directory-view"]');
      return {
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        paneOverflow: pane ? pane.scrollWidth - pane.clientWidth : 0,
        dirOverflow: dir ? dir.scrollWidth - dir.clientWidth : 0,
      };
    });
    assert.ok(
      mobileMetrics.docOverflow <= 1,
      `unexpected mobile doc overflow: ${JSON.stringify(mobileMetrics)}`,
    );
    assert.ok(
      mobileMetrics.paneOverflow <= 1,
      `unexpected mobile pane overflow: ${JSON.stringify(mobileMetrics)}`,
    );
    assert.ok(
      mobileMetrics.dirOverflow <= 1,
      `unexpected mobile dir overflow: ${JSON.stringify(mobileMetrics)}`,
    );

    await assertNoDarkModeWhiteBars(page, [
      '[data-testid="pier-side-pane"]',
      '[data-testid="artifact-directory-view"]',
      '.pier-dir-header',
      '[data-testid="artifact-dir-filter"]',
      '.pier-dir-body',
    ]);

    await page.getByTestId('artifact-dir-entry').filter({ hasText: 'engine.ts' }).click();
    const codeView = page.getByTestId('artifact-code-view');
    await codeView.waitFor();
    assert.match((await codeView.textContent()) ?? '', /runEngine/);

    // Also verify Mobile 390px × Light mode zero overflow
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
    });
    const lightOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(lightOverflow <= 1, `unexpected mobile light overflow: ${lightOverflow}`);

    assert.deepEqual(pageErrors, [], `unexpected pageerror: ${pageErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join('; ')}`);
  },
);

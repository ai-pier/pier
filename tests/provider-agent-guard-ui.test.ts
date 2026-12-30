import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import type { Adapter } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';
import { ProviderStore } from '../apps/daemon/src/provider-store.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';

test(
  'NewSession provider filter enforces the agents whitelist in the browser',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-agent-guard-ui-'));
    const makeAdapter = (agent: string): Adapter => ({
      agent,
      supportedWireApis: ['anthropic-messages'],
      async list() {
        return [];
      },
      async lookup() {
        throw new Error('not_found');
      },
      async read() {
        throw new Error('not_found');
      },
      async create(_cwd, _text, _images, settings) {
        return { nativeId: agent + '-native-' + Math.random().toString(36).slice(2, 10) };
      },
      async send(id) {
        return { nativeId: id };
      },
    });

    const providers = new ProviderStore(join(root, 'providers'), {});
    providers.upsert({
      id: 'proxy-anthropic',
      label: 'Whitelisted Anthropic Proxy',
      wireApi: 'anthropic-messages',
      baseUrl: 'http://127.0.0.1:9',
      agents: ['claude'],
    });
    providers.setDefault('proxy-anthropic');

    const service = new PierService(
      [
        { adapter: makeAdapter('claude'), source: 'claude-fixture', identityNamespace: 'claude' },
        {
          adapter: makeAdapter('alt-runtime'),
          source: 'alt-fixture',
          identityNamespace: 'alt',
        },
      ],
      ({ cwd }) => cwd === root,
    );
    const journal = new SendJournal(join(root, 'state'));
    const app = buildServer({
      service,
      journal,
      providers,
      webRoot: fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    t.after(async () => {
      await browser.close();
      await app.close();
      await rm(root, { recursive: true, force: true });
    });

    const page = await browser.newPage();
    let proxyModelRequests = 0;
    page.on('request', (req) => {
      if (req.url().includes('/api/providers/proxy-anthropic/models')) {
        proxyModelRequests += 1;
      }
    });
    await page.addInitScript(
      (token) => sessionStorage.setItem('ai-pier.token', token),
      journal.token,
    );
    await page.goto(baseUrl);
    const home = page.getByTestId('home-composer');
    await home.waitFor();
    await home.getByTestId('home-env-summary').click();
    const envPanel = home.getByTestId('home-env-panel');
    await envPanel.waitFor({ state: 'visible' });
    const cwdInput = envPanel.getByLabel('本机工作目录');
    await cwdInput.fill(root);
    await cwdInput.press('Escape');
    await envPanel.getByRole('button', { name: '关闭', exact: true }).click();
    await envPanel.waitFor({ state: 'hidden' });
    await home.getByTestId('new-session-exec-trigger').click();
    const panel = page.getByTestId('execution-panel');
    await panel.waitFor();

    // The whitelisted default proxy is offered and selected for claude.
    await panel.getByTestId('exec-runtime-claude').click();
    const claudeOption = panel.getByTestId('provider-option-proxy-anthropic');
    await claudeOption.waitFor();
    assert.equal(await claudeOption.getAttribute('aria-checked'), 'true');
    await panel.getByTestId('exec-provider-default-proxy-anthropic').waitFor();
    await page.waitForTimeout(300);
    assert.ok(
      proxyModelRequests <= 2,
      `failed proxy model catalog must not trigger a prefetch loop (observed ${proxyModelRequests} requests)`,
    );

    // Switching to the outside-whitelist runtime removes the proxy entirely.
    await panel.getByTestId('exec-runtime-alt-runtime').click();
    await panel
      .getByTestId('provider-option-proxy-anthropic')
      .waitFor({ state: 'detached' })
      .catch(() => undefined);
    assert.equal(await panel.getByTestId('provider-option-proxy-anthropic').count(), 0);
    const nativeOption = panel.getByTestId('provider-option-native');
    await nativeOption.waitFor();
    assert.equal(await nativeOption.getAttribute('aria-checked'), 'true');
  },
);

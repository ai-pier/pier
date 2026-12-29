import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright';
import { DeviceHub } from '../apps/daemon/src/device-hub.ts';
import { DevicesStore } from '../apps/daemon/src/devices-store.ts';
import { createHubPublicPinResolver } from '../apps/daemon/src/hub-origin-suggest.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { ensureLanCertificate, LanTlsManager } from '../apps/daemon/src/lan-tls.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  injectRelatedWebAppManifestId,
  resolveManifestScopeId,
} from '../apps/daemon/src/server/web-static.ts';
import {
  derivePwaInstallState,
  detectAndroidBrand,
  detectMobileBrowser,
  detectBrowserInstallHint,
  detectClientPlatform,
  getLanCaDesktopFilename,
  getLanCaTrustCommand,
  hasInstalledRelatedWebApp,
  isTlsCertificateSwError,
  resolveLaunchNavigation,
  resolveLanCaStatus,
  resolveManifestIdentity,
  resolveStandaloneWindowState,
  resolveSwRegistrationTarget,
} from '../apps/web/src/pwa-install.ts';
import type { Adapter, NativeSession } from '../packages/core/src/index.ts';
import { PierService } from '../packages/core/src/service.ts';

test('PWA helpers resolve root/subpath SW targets, launchQueue navigation, browser hints, and install states', () => {
  // 1. SW target resolution
  assert.deepEqual(
    resolveSwRegistrationTarget('/manifest.webmanifest', 'https://pier.example.com/#session=s1'),
    {
      scriptUrl: 'https://pier.example.com/sw.js',
      scope: '/',
    },
  );
  assert.deepEqual(
    resolveSwRegistrationTarget(
      '/pier-hub/manifest.webmanifest',
      'https://pier.example.com/pier-hub/?view=settings',
    ),
    {
      scriptUrl: 'https://pier.example.com/pier-hub/sw.js',
      scope: '/pier-hub/',
    },
  );
  assert.deepEqual(
    resolveSwRegistrationTarget('./manifest.webmanifest', 'http://127.0.0.1:3847/'),
    {
      scriptUrl: 'http://127.0.0.1:3847/sw.js',
      scope: '/',
    },
  );
  assert.equal(
    resolveSwRegistrationTarget(
      'https://other.example.com/manifest.webmanifest',
      'https://pier.example.com/',
    ),
    null,
  );
  assert.equal(resolveSwRegistrationTarget(null, 'https://pier.example.com/'), null);

  // 2. launchQueue navigation resolution
  const rootScope = 'https://pier.example.com/';
  assert.equal(
    resolveLaunchNavigation(
      'https://pier.example.com/',
      'https://pier.example.com/#session=abc',
      rootScope,
    ),
    null,
    'bare start URL must preserve active session when focusing existing desktop window',
  );
  assert.equal(
    resolveLaunchNavigation(
      'https://pier.example.com/index.html',
      'https://pier.example.com/#session=abc',
      rootScope,
    ),
    null,
  );
  assert.equal(
    resolveLaunchNavigation(
      'https://pier.example.com/?view=settings',
      'https://pier.example.com/#session=abc',
      rootScope,
    ),
    'https://pier.example.com/?view=settings#session=abc',
    'view shortcut preserves active session hash for Back navigation',
  );
  assert.equal(
    resolveLaunchNavigation(
      'https://pier.example.com/#compose=1',
      'https://pier.example.com/?view=settings#session=abc',
      rootScope,
    ),
    'https://pier.example.com/#compose=1',
    'compose shortcut clears view query and opens new-session composer',
  );
  assert.equal(
    resolveLaunchNavigation(
      'https://pier.example.com/#session=next',
      'https://pier.example.com/?view=plugins#session=old',
      rootScope,
    ),
    'https://pier.example.com/#session=next',
  );
  assert.equal(
    resolveLaunchNavigation(
      'https://pier.example.com/?view=settings',
      'https://pier.example.com/?view=settings',
      rootScope,
    ),
    null,
    'identical cold-launch URL must be a no-op',
  );
  assert.equal(
    resolveLaunchNavigation(
      'https://pier.example.com/?view=settings',
      'https://pier.example.com/#share=guest-token',
      rootScope,
    ),
    null,
    'guest share window must never be hijacked by launchQueue',
  );
  assert.equal(
    resolveLaunchNavigation(
      'https://pier.example.com/examples/?view=settings',
      'https://pier.example.com/',
      rootScope,
    ),
    null,
  );
  assert.equal(
    resolveLaunchNavigation(
      'https://evil.example.com/?view=settings',
      'https://pier.example.com/',
      rootScope,
    ),
    null,
  );
  assert.equal(
    resolveLaunchNavigation(
      'https://pier.example.com/pier-hub/?view=plugins',
      'https://pier.example.com/pier-hub/#session=s1',
      'https://pier.example.com/pier-hub/',
    ),
    'https://pier.example.com/pier-hub/?view=plugins#session=s1',
  );
  assert.equal(
    resolveLaunchNavigation(
      'https://pier.example.com/?view=plugins',
      'https://pier.example.com/pier-hub/',
      'https://pier.example.com/pier-hub/',
    ),
    null,
  );

  // 3. Browser install hint classification
  assert.equal(
    detectBrowserInstallHint(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15',
      'MacIntel',
      0,
    ),
    'safari-macos',
  );
  assert.equal(
    detectBrowserInstallHint(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      'iPhone',
      5,
    ),
    'safari-ios',
  );
  assert.equal(
    detectBrowserInstallHint(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      'MacIntel',
      5,
    ),
    'safari-ios',
  );
  assert.equal(
    detectBrowserInstallHint(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'MacIntel',
      0,
    ),
    'chromium-or-other',
  );

  // 4. Client platform & TLS SW error classification
  assert.equal(
    detectClientPlatform(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      'MacIntel',
      0,
    ),
    'macos',
  );
  assert.equal(
    detectClientPlatform(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edg/131.0.0.0',
      'Win32',
      0,
    ),
    'windows',
  );
  assert.equal(
    detectClientPlatform(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1',
      'iPhone',
      5,
    ),
    'ios',
  );
  assert.equal(
    detectClientPlatform(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
      'Linux armv8l',
      5,
    ),
    'android',
  );
  assert.equal(
    detectClientPlatform(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      'Linux x86_64',
      0,
    ),
    'linux',
  );

  for (const [ua, brand] of [
    ['Redmi', 'xiaomi'],
    ['HONOR', 'huawei'],
    ['Realme', 'oppo'],
    ['iQOO', 'vivo'],
    ['SM-S9280', 'samsung'],
    ['Pixel 8', 'stock'],
  ])
    assert.equal(detectAndroidBrand('Android 14; ' + ua), brand);
  for (const browser of ['MicroMessenger', 'Lark', 'DingTalk', 'QQ/8', 'Weibo', 'Aweme']) {
    assert.equal(detectMobileBrowser('Android Chrome/131 ' + browser), 'in-app');
  }
  assert.equal(detectMobileBrowser('iPhone Safari/604.1'), 'ios');
  assert.equal(detectMobileBrowser('Android Chrome/131 EdgA/131'), 'edge');
  assert.equal(detectMobileBrowser('Android Chrome/131 MiuiBrowser/18'), 'other');
  assert.equal(detectMobileBrowser('Android Chrome/131'), 'chrome');

  assert.equal(
    isTlsCertificateSwError(
      new DOMException(
        'Failed to register a ServiceWorker: An SSL certificate error occurred when fetching the script.',
        'SecurityError',
      ),
      'https:',
    ),
    true,
  );
  assert.equal(
    isTlsCertificateSwError(
      new DOMException('The operation is insecure.', 'SecurityError'),
      'https:',
    ),
    false,
  );
  assert.equal(
    isTlsCertificateSwError(
      new DOMException('An SSL certificate error occurred', 'SecurityError'),
      'http:',
    ),
    false,
  );
  assert.equal(
    isTlsCertificateSwError(
      new DOMException(
        "Failed to register a ServiceWorker for scope ('https://ssl.example.test/') with script ('https://ssl.example.test/sw.js'): A bad HTTP response code (404) was received.",
        'TypeError',
      ),
      'https:',
    ),
    false,
    'hostname containing ssl/tls must not false-positive on ordinary SW 404',
  );
  assert.equal(
    isTlsCertificateSwError(new Error('TLS protocol version unsupported'), 'https:'),
    false,
  );
  assert.equal(
    isTlsCertificateSwError(new DOMException('服务器证书不受信任', 'SecurityError'), 'https:'),
    true,
  );
  assert.equal(
    isTlsCertificateSwError(new Error('NET::ERR_CERT_AUTHORITY_INVALID'), 'https:'),
    true,
  );

  // 4b. Install guide LAN CA origin/active guard (P1-3: never guide Pier CA for unrelated external proxy)
  const activeLan = {
    enabled: true,
    active: true,
    origin: 'https://10.0.0.8:4477',
    caAvailable: true,
    caFingerprint: 'AA:BB',
  };
  assert.equal(
    resolveLanCaStatus({
      lanExposure: activeLan,
      currentOrigin: 'https://10.0.0.8:4477',
    }),
    'managed',
  );
  assert.equal(
    resolveLanCaStatus({
      lanExposure: { ...activeLan, origin: 'https://10.0.0.8:443' },
      currentOrigin: 'https://10.0.0.8',
    }),
    'managed',
  );
  assert.equal(
    resolveLanCaStatus({
      lanExposure: activeLan,
      currentOrigin: 'https://10.0.0.8:8443',
    }),
    'external',
    'external reverse proxy origin must never offer Pier Root CA even while LAN HTTPS is active',
  );
  assert.equal(
    resolveLanCaStatus({
      lanExposure: { ...activeLan, enabled: false, active: false },
      currentOrigin: 'https://10.0.0.8:4477',
    }),
    'external',
    'disabled LAN HTTPS with leftover CA on disk must not offer Pier Root CA in the install guide',
  );
  assert.equal(
    resolveLanCaStatus({
      lanExposure: { ...activeLan, caAvailable: false },
      currentOrigin: 'https://10.0.0.8:4477',
    }),
    'external',
  );
  assert.equal(
    resolveLanCaStatus({ loading: true, currentOrigin: 'https://10.0.0.8:4477' }),
    'loading',
  );
  assert.equal(
    resolveLanCaStatus({ error: true, currentOrigin: 'https://10.0.0.8:4477' }),
    'unknown',
  );
  assert.equal(
    resolveLanCaStatus({
      lanExposure: undefined,
      currentOrigin: 'https://10.0.0.8:4477',
    }),
    'unknown',
  );

  // 5. State derivation precedence
  const baseInput = {
    hasManifest: true,
    isShowcase: false,
    isSecureContext: true,
    isHttps: true,
    certUntrusted: false,
    isStandalone: false,
    appInstalled: false,
    hasDeferredPrompt: false,
    prompting: false,
    lastOutcome: null as 'accepted' | 'dismissed' | null,
    browserHint: 'chromium-or-other' as const,
  };
  assert.equal(derivePwaInstallState({ ...baseInput, hasManifest: false }).status, 'unavailable');
  assert.equal(derivePwaInstallState({ ...baseInput, isShowcase: true }).status, 'unavailable');
  const standaloneState = derivePwaInstallState({ ...baseInput, isStandalone: true });
  assert.equal(standaloneState.status, 'installed');
  assert.equal(standaloneState.runningStandalone, true);
  const appInstalledState = derivePwaInstallState({ ...baseInput, appInstalled: true });
  assert.equal(appInstalledState.status, 'installed');
  assert.equal(appInstalledState.runningStandalone, false);
  const relatedInstalledState = derivePwaInstallState({ ...baseInput, relatedAppInstalled: true });
  assert.equal(relatedInstalledState.status, 'installed');
  assert.equal(relatedInstalledState.runningStandalone, false);
  assert.equal(derivePwaInstallState({ ...baseInput, isSecureContext: false }).status, 'insecure');
  assert.equal(
    derivePwaInstallState({ ...baseInput, isHttps: true, certUntrusted: true }).status,
    'cert-untrusted',
  );
  assert.equal(
    derivePwaInstallState({ ...baseInput, isHttps: false, certUntrusted: true }).status,
    'manual',
  );
  assert.equal(
    derivePwaInstallState({ ...baseInput, hasDeferredPrompt: true }).status,
    'prompt-ready',
  );
  assert.equal(derivePwaInstallState(baseInput).status, 'manual');

  // 6. Manifest identity & related-apps matching
  const rootIdentity = resolveManifestIdentity(
    './manifest.webmanifest',
    'https://10.37.192.228:4477/#session=s1',
  );
  assert.deepEqual(rootIdentity, {
    manifestUrl: 'https://10.37.192.228:4477/manifest.webmanifest',
    manifestId: 'https://10.37.192.228:4477/',
  });
  const subpathIdentity = resolveManifestIdentity(
    '/pier-hub/manifest.webmanifest',
    'https://pier.example.com/pier-hub/?view=settings',
  );
  assert.deepEqual(subpathIdentity, {
    manifestUrl: 'https://pier.example.com/pier-hub/manifest.webmanifest',
    manifestId: 'https://pier.example.com/pier-hub/',
  });
  assert.equal(
    resolveManifestIdentity(
      'https://other.example.com/manifest.webmanifest',
      'https://pier.example.com/',
    ),
    null,
  );
  assert.equal(
    hasInstalledRelatedWebApp(
      [{ platform: 'webapp', id: 'https://10.37.192.228:4477/' }],
      rootIdentity,
    ),
    true,
  );
  assert.equal(
    hasInstalledRelatedWebApp(
      [{ platform: 'webapp', url: 'https://10.37.192.228:4477/manifest.webmanifest' }],
      rootIdentity,
    ),
    true,
  );
  assert.equal(
    hasInstalledRelatedWebApp(
      [
        {
          platform: 'webapp',
          id: 'https://pier.example.com/pier-hub/',
          url: 'https://pier.example.com/pier-hub/manifest.webmanifest',
        },
      ],
      subpathIdentity,
    ),
    true,
  );
  assert.equal(
    hasInstalledRelatedWebApp(
      [{ platform: 'webapp', id: 'https://other.example.com/' }],
      rootIdentity,
    ),
    false,
  );
  assert.equal(
    hasInstalledRelatedWebApp(
      [{ platform: 'webapp', id: 'https://pier.example.com/' }],
      subpathIdentity,
    ),
    false,
  );
  assert.equal(
    hasInstalledRelatedWebApp([{ platform: 'play', id: 'com.example.app' }], rootIdentity),
    false,
  );
  assert.equal(hasInstalledRelatedWebApp([], rootIdentity), false);

  // 7. Standalone window continuity across OS fullscreen without misclassifying normal browser tabs
  assert.deepEqual(
    resolveStandaloneWindowState({
      directStandalone: true,
      isBrowserMode: false,
      isFullscreenMode: false,
      launchQueueTriggered: false,
      persistedStandalone: false,
    }),
    { runningStandalone: true, nextPersistedStandalone: true },
  );
  assert.deepEqual(
    resolveStandaloneWindowState({
      directStandalone: false,
      isBrowserMode: false,
      isFullscreenMode: true,
      launchQueueTriggered: false,
      persistedStandalone: true,
    }),
    { runningStandalone: true, nextPersistedStandalone: true },
  );
  assert.deepEqual(
    resolveStandaloneWindowState({
      directStandalone: false,
      isBrowserMode: false,
      isFullscreenMode: true,
      launchQueueTriggered: false,
      persistedStandalone: false,
    }),
    { runningStandalone: false, nextPersistedStandalone: false },
  );
  assert.deepEqual(
    resolveStandaloneWindowState({
      directStandalone: false,
      isBrowserMode: true,
      isFullscreenMode: false,
      launchQueueTriggered: true,
      persistedStandalone: true,
    }),
    { runningStandalone: false, nextPersistedStandalone: false },
  );
  assert.deepEqual(
    resolveStandaloneWindowState({
      directStandalone: false,
      isBrowserMode: false,
      isFullscreenMode: true,
      launchQueueTriggered: true,
      persistedStandalone: false,
    }),
    { runningStandalone: true, nextPersistedStandalone: true },
  );

  // 8. Chromium resolves the top-level id against the start URL's origin.
  const rawManifest = JSON.stringify({
    id: './',
    start_url: './',
    related_applications: [
      { platform: 'webapp', url: './manifest.webmanifest' },
      { platform: 'play', id: 'com.example.app' },
    ],
  });
  for (const identity of [rootIdentity, subpathIdentity]) {
    const manifest = JSON.parse(injectRelatedWebAppManifestId(rawManifest, identity.manifestId));
    const startUrlOrigin = new URL(manifest.start_url, identity.manifestUrl).origin;
    const installedId = new URL(manifest.id, startUrlOrigin).href;
    assert.equal(installedId, identity.manifestId);
    assert.deepEqual(manifest.related_applications, [
      { platform: 'webapp', url: './manifest.webmanifest', id: installedId },
      { platform: 'play', id: 'com.example.app' },
    ]);
    assert.ok(hasInstalledRelatedWebApp([{ platform: 'webapp', id: installedId }], identity));
  }
  assert.equal(injectRelatedWebAppManifestId('{bad json', 'https://example.test/'), '{bad json');

  // 9. Request-scoped manifest ID resolution respects proxy trust boundaries and subpaths
  const fakeReq = (init: {
    protocol?: string;
    headers?: Record<string, string>;
    remoteAddress?: string;
  }) =>
    ({
      protocol: init.protocol ?? 'http',
      headers: init.headers ?? {},
      raw: { socket: { remoteAddress: init.remoteAddress ?? '127.0.0.1' } },
    }) as Parameters<typeof resolveManifestScopeId>[0];
  assert.equal(
    resolveManifestScopeId(fakeReq({ headers: { host: '127.0.0.1:4477' } })),
    'http://127.0.0.1:4477/',
  );
  assert.equal(
    resolveManifestScopeId(
      fakeReq({
        headers: { host: '10.37.192.228:4477', 'x-forwarded-proto': 'https' },
        remoteAddress: '127.0.0.1',
      }),
    ),
    'https://10.37.192.228:4477/',
  );
  assert.equal(
    resolveManifestScopeId(
      fakeReq({
        headers: { host: '10.37.192.228:4477', 'x-forwarded-proto': 'https' },
        remoteAddress: '10.0.0.99',
      }),
    ),
    'http://10.37.192.228:4477/',
    'untrusted remote peer must not spoof x-forwarded-proto',
  );
  assert.equal(
    resolveManifestScopeId(
      fakeReq({
        protocol: 'https',
        headers: { ':authority': 'pier.example.com', 'x-forwarded-prefix': '/pier-hub' },
        remoteAddress: '10.0.0.99',
      }),
      { publicBasePath: '/default', trustForwardedPrefix: true },
    ),
    'https://pier.example.com/pier-hub/',
  );
  assert.equal(
    resolveManifestScopeId(
      fakeReq({
        protocol: 'https',
        headers: { host: 'pier.example.com', 'x-forwarded-prefix': '/spoofed' },
        remoteAddress: '10.0.0.99',
      }),
      { publicBasePath: '/pier-hub', trustForwardedPrefix: false },
    ),
    'https://pier.example.com/pier-hub/',
  );
});

test('desktop CA filenames use the first eight hex digits and fall back to a safe base', () => {
  const fingerprint = 'E1:95:38:7F:AB:CD';
  assert.equal(getLanCaDesktopFilename(fingerprint), 'ai-pier-root-ca-e195387f.crt');
  assert.equal(getLanCaDesktopFilename('AB-CD-12-34', 'local.crt'), 'local-abcd1234.crt');
  assert.equal(getLanCaDesktopFilename('ABCD1234', 'local'), 'local-abcd1234');
  assert.equal(getLanCaDesktopFilename(fingerprint, '../ca.crt'), 'ai-pier-root-ca-e195387f.crt');
  assert.equal(getLanCaDesktopFilename('AB:CD:12:3Z', 'local.crt'), 'local.crt');
  assert.equal(getLanCaDesktopFilename('invalid', '../ca.crt'), 'ai-pier-root-ca.crt');
  assert.equal(getLanCaDesktopFilename(), 'ai-pier-root-ca.crt');
});

test('desktop CA commands report success only after installation in the selected language', () => {
  const mac =
    'sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ~/Downloads/ai-pier-root-ca.crt && echo';
  const windows =
    'Import-Certificate -FilePath "$HOME\\Downloads\\ai-pier-root-ca.crt" -CertStoreLocation Cert:\\LocalMachine\\Root; if ($?) { Write-Host';
  const linux =
    'sudo install -m 0644 ~/Downloads/ai-pier-root-ca.crt /usr/local/share/ca-certificates/ai-pier-root-ca.crt && sudo update-ca-certificates && echo';
  assert.equal(
    getLanCaTrustCommand('macos'),
    `${mac} '✓ 证书已安装成功，请按 ⌘Q 彻底退出并重开浏览器'`,
  );
  assert.equal(
    getLanCaTrustCommand('macos', undefined, 'en'),
    `${mac} '✓ Certificate trusted. Quit (Cmd+Q) and reopen your browser.'`,
  );
  assert.equal(
    getLanCaTrustCommand('windows'),
    `${windows} '✓ 证书已安装成功，请彻底退出并重开浏览器' }`,
  );
  assert.equal(
    getLanCaTrustCommand('windows', undefined, 'en'),
    `${windows} '✓ Certificate trusted. Quit and reopen your browser.' }`,
  );
  assert.equal(getLanCaTrustCommand('linux'), `${linux} '✓ 证书已安装成功，请彻底重启浏览器'`);
  assert.equal(
    getLanCaTrustCommand('linux', undefined, 'en'),
    `${linux} '✓ Certificate trusted. Restart your browser.'`,
  );
  assert.equal(getLanCaTrustCommand('ios'), null);
  assert.equal(getLanCaTrustCommand('android'), null);
  assert.equal(getLanCaTrustCommand('macos', 'bad; rm -rf /.crt'), getLanCaTrustCommand('macos'));
});

async function desktopFixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'pier-pc-pwa-'));
  const session: NativeSession = {
    nativeId: '22222222-2222-4222-8222-222222222222',
    title: 'PC 桌面 PWA 验收会话',
    activity: { state: 'idle' },
    cwd: directory,
    updatedAt: new Date().toISOString(),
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
        messages: [
          { id: 'pc-1', role: 'user', text: '检查桌面 PWA 安装能力' },
          { id: 'pc-2', role: 'assistant', text: '桌面独立窗口与快捷方式就绪。' },
        ],
        access: { mode: 'reply' },
      };
    },
    async send() {
      assert.fail('Read-only PC PWA E2E must not send');
    },
  };
  const service = new PierService([{ adapter, source: 'pc-pwa' }], () => true);
  const id = (await service.list()).sessions[0].id;
  const journal = new SendJournal(directory);
  const server = buildServer({ service, journal, webRoot: resolve('apps/web/dist') });
  const base = await server.listen({ host: '127.0.0.1', port: 0 });
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  t.after(async () => {
    await browser.close();
    await server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const thread = base + '/#token=' + journal.token + '&session=' + encodeURIComponent(id);
  return { browser, base, thread, id, token: journal.token };
}

test('Escape isolates the install dialog from provider drafts below and the command palette above', async (t) => {
  const { browser, thread } = await desktopFixture(t);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(thread);
  await page.getByTestId('nav-providers-btn').click();
  const providers = page.getByTestId('providers-dialog');
  const label = providers.getByTestId('provider-label-input');
  await label.fill('未保存的通道');
  await page.keyboard.press('Control+k');
  await page.locator('[data-command-id="install-guide"]').click();
  const install = page.getByTestId('install-app-dialog');
  await install.waitFor();
  await page.keyboard.press('Escape');
  await install.waitFor({ state: 'detached' });
  assert.ok(await providers.isVisible());
  assert.equal(await label.inputValue(), '未保存的通道');

  await providers.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByTestId('nav-install-guide-btn').click();
  await install.waitFor();
  await page.keyboard.press('Control+k');
  const palette = page.getByTestId('command-palette-dialog');
  await palette.waitFor();
  await page.keyboard.press('Escape');
  await palette.waitFor({ state: 'hidden' });
  assert.ok(await install.isVisible());
});

test('desktop workbench auto-registers sw.js, exposes in-app PWA install entries, and handles launchQueue shortcuts in-place', async (t) => {
  const { browser, base, thread, id } = await desktopFixture(t);

  await t.test(
    'auto SW registration, beforeinstallprompt install flow, and dynamic titles',
    async () => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      t.after(() => context.close());
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));

      await page.goto(thread);
      await page.locator('.transcript [data-message-id]').first().waitFor();

      // 1. SW is registered automatically on the real workbench without notify plugin
      const swReg = await page.waitForFunction(async () => {
        if (!('serviceWorker' in navigator)) return null;
        const reg = await navigator.serviceWorker.getRegistration();
        const scriptUrl =
          reg?.active?.scriptURL || reg?.installing?.scriptURL || reg?.waiting?.scriptURL;
        return reg && scriptUrl ? { scope: reg.scope, scriptUrl } : null;
      });
      const swInfo = (await swReg.jsonValue()) as { scope: string; scriptUrl: string };
      assert.equal(swInfo.scope, base + '/');
      assert.equal(swInfo.scriptUrl, base + '/sw.js');

      // 2. Dynamic desktop window title tracks session & views
      assert.equal(await page.title(), 'PC 桌面 PWA 验收会话 · AI Pier');

      // Manual setup overlays the current thread and never navigates to Settings.
      const threadUrl = page.url();
      const guideButton = page.getByTestId('nav-install-guide-btn');
      const dialog = page.getByTestId('install-app-dialog');
      assert.equal(await page.getByTestId('nav-install-pwa-btn').count(), 0);
      assert.equal(await guideButton.locator('.rail-btn-dot').count(), 0);
      await guideButton.click();
      await dialog.waitFor();
      assert.equal(await dialog.getAttribute('data-status'), 'manual');
      assert.equal(await dialog.getAttribute('aria-modal'), 'true');
      assert.equal(page.url(), threadUrl);
      assert.equal(await page.locator('.transcript [data-message-id]').first().isVisible(), true);
      assert.equal(await page.locator('.settings-page').count(), 0);
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });

      await page.keyboard.press('Control+k');
      await page.getByTestId('command-palette-search').fill('安装独立应用');
      await page.locator('[data-command-id="install-guide"]').click();
      await dialog.getByRole('button', { name: '关闭' }).click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(page.url(), threadUrl);

      await page.getByRole('button', { name: '设置' }).click();
      await page.getByRole('heading', { name: '常规' }).waitFor();
      assert.equal(await page.title(), '设置 · AI Pier');
      const settings = page.locator('.settings-page');
      assert.equal(await settings.locator('.pwa-install-control').count(), 0);
      assert.doesNotMatch(await settings.innerText(), /安装 AI Pier|独立应用|PWA/i);
      await settings.getByRole('searchbox', { name: '搜索设置' }).fill('PWA');
      await settings.getByText('没有找到匹配的设置').waitFor();
      await page.getByRole('button', { name: '返回应用' }).click();
      await page.locator('.transcript [data-message-id]').first().waitFor();

      // A native prompt replaces the guide in both desktop entry points.
      await page.evaluate(() => {
        const w = window as unknown as { __promptCalls?: number; __resolveChoice?: () => void };
        w.__promptCalls = 0;
        const evt = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
          prompt(): Promise<void>;
          userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
        };
        evt.prompt = async () => {
          w.__promptCalls = (w.__promptCalls ?? 0) + 1;
        };
        evt.userChoice = new Promise((resolve) => {
          w.__resolveChoice = () => resolve({ outcome: 'accepted' });
        });
        window.dispatchEvent(evt);
      });

      const railInstallBtn = page.getByTestId('nav-install-pwa-btn');
      await railInstallBtn.waitFor();
      assert.equal(await guideButton.count(), 0);

      // Command Palette includes host:install-pwa command when prompt-ready
      await page.getByTestId('command-palette-trigger').click();
      const paletteInstallItem = page.locator(
        '[data-testid="plugin-command-item"][data-plugin="host"][data-command-id="install-pwa"]',
      );
      await paletteInstallItem.waitFor();
      assert.equal(await page.locator('[data-command-id="install-guide"]').count(), 0);
      await page.keyboard.press('Escape');

      // Trigger install via rail button and accept
      await railInstallBtn.click();
      await page.evaluate(() => {
        const w = window as unknown as { __resolveChoice?: () => void };
        w.__resolveChoice?.();
        window.dispatchEvent(new Event('appinstalled'));
      });

      await railInstallBtn.waitFor({ state: 'detached' });
      assert.equal(
        await page.evaluate(() => (window as unknown as { __promptCalls?: number }).__promptCalls),
        1,
      );

      assert.equal(await guideButton.count(), 0);
      assert.equal(await dialog.count(), 0);
      await page.keyboard.press('Control+k');
      await page.getByTestId('command-palette-search').fill('装到手机');
      await page.locator('[data-command-id="install-guide"]').click();
      await dialog.getByText(/此设备已安装 AI Pier/).waitFor();
      await dialog.getByText(/手机浏览器登录工作区/).waitFor();
      await page.mouse.click(10, 10);
      await dialog.waitFor({ state: 'detached' });
      assert.deepEqual(errors, []);
    },
  );

  await t.test(
    'dismissed install prompt returns to manual guidance and standalone mode reports installed',
    async () => {
      const dismissContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      t.after(() => dismissContext.close());
      const page = await dismissContext.newPage();
      await page.goto(thread);
      await page.locator('.transcript [data-message-id]').first().waitFor();

      await page.evaluate(() => {
        const evt = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
          prompt(): Promise<void>;
          userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
        };
        evt.prompt = async () => {};
        evt.userChoice = Promise.resolve({ outcome: 'dismissed' });
        window.dispatchEvent(evt);
      });

      await page.keyboard.press('Control+k');
      await page.locator('[data-command-id="install-pwa"]').click();
      await page.getByTestId('nav-install-guide-btn').click();
      const dialog = page.getByTestId('install-app-dialog');
      await dialog.waitFor();
      assert.equal(await dialog.getAttribute('data-status'), 'manual');
      assert.match(await dialog.innerText(), /已取消|dismissed/i);

      const standaloneContext = await browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      t.after(() => standaloneContext.close());
      await standaloneContext.addInitScript(() => {
        const origMatchMedia = window.matchMedia.bind(window);
        window.matchMedia = (query: string) => {
          if (query === '(display-mode: standalone)') {
            return {
              matches: true,
              media: query,
              onchange: null,
              addEventListener() {},
              removeEventListener() {},
              addListener() {},
              removeListener() {},
              dispatchEvent: () => false,
            } as MediaQueryList;
          }
          return origMatchMedia(query);
        };
      });
      const standalonePage = await standaloneContext.newPage();
      await standalonePage.goto(thread);
      await standalonePage.locator('.transcript [data-message-id]').first().waitFor();
      assert.equal(await standalonePage.getByTestId('nav-install-pwa-btn').count(), 0);
      assert.equal(await standalonePage.getByTestId('nav-install-guide-btn').count(), 0);
      await standalonePage.keyboard.press('Control+k');
      await standalonePage.locator('[data-command-id="install-guide"]').click();
      await standalonePage
        .getByTestId('install-app-dialog')
        .getByText(/已作为独立应用运行/)
        .waitFor();
    },
  );

  await t.test(
    'fullscreen PWA stays installed while uninstalled fullscreen browser tab still shows install button',
    async () => {
      // 1. Daemon serves manifest.webmanifest with absolute same-origin webapp id for desktop Chrome 140+
      const manifestRes = await fetch(`${base}/manifest.webmanifest`);
      assert.equal(manifestRes.status, 200);
      assert.equal(manifestRes.headers.get('cache-control'), 'no-cache');
      const liveManifest = (await manifestRes.json()) as {
        id: string;
        prefer_related_applications?: boolean;
        related_applications?: Array<{ platform: string; url?: string; id?: string }>;
      };
      assert.equal(liveManifest.id, `${base}/`);
      assert.equal(liveManifest.prefer_related_applications, false);
      assert.deepEqual(liveManifest.related_applications, [
        {
          platform: 'webapp',
          url: './manifest.webmanifest',
          id: `${base}/`,
        },
      ]);

      // 2. Installed PWA transitioning standalone -> fullscreen -> reload keeps installed status
      const pwaFullscreenCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      t.after(() => pwaFullscreenCtx.close());
      await pwaFullscreenCtx.addInitScript(() => {
        const w = window as unknown as {
          __displayMode?: string;
          __setDisplayMode?: (next: string) => void;
        };
        const savedMode = sessionStorage.getItem('__test_display_mode');
        w.__displayMode = savedMode || 'standalone';
        const listeners = new Map<string, Set<() => void>>();
        const origMatchMedia = window.matchMedia.bind(window);
        window.matchMedia = (query: string) => {
          const match = /^\(display-mode:\s*([a-z-]+)\)$/.exec(query);
          if (!match) return origMatchMedia(query);
          const mode = match[1];
          let set = listeners.get(mode);
          if (!set) {
            set = new Set();
            listeners.set(mode, set);
          }
          const mql = {
            get matches() {
              return w.__displayMode === mode;
            },
            media: query,
            onchange: null,
            addEventListener(_type: string, fn: () => void) {
              set!.add(fn);
            },
            removeEventListener(_type: string, fn: () => void) {
              set!.delete(fn);
            },
            addListener() {},
            removeListener() {},
            dispatchEvent: () => false,
          };
          return mql as unknown as MediaQueryList;
        };
        w.__setDisplayMode = (next: string) => {
          const prev = w.__displayMode;
          w.__displayMode = next;
          sessionStorage.setItem('__test_display_mode', next);
          for (const key of new Set([prev, next])) {
            if (!key) continue;
            for (const fn of listeners.get(key) ?? []) fn();
          }
        };
        Object.defineProperty(navigator, 'getInstalledRelatedApps', {
          configurable: true,
          value: async () => [],
        });
      });
      const pwaPage = await pwaFullscreenCtx.newPage();
      await pwaPage.goto(thread);
      await pwaPage.locator('.transcript [data-message-id]').first().waitFor();
      assert.equal(await pwaPage.getByTestId('nav-install-guide-btn').count(), 0);
      assert.equal(await pwaPage.getByTestId('nav-install-pwa-btn').count(), 0);

      // Enter OS fullscreen (macOS green button / F11): standalone flips false, fullscreen flips true
      await pwaPage.evaluate(() => {
        (window as unknown as { __setDisplayMode?: (m: string) => void }).__setDisplayMode?.(
          'fullscreen',
        );
      });
      assert.equal(await pwaPage.getByTestId('nav-install-guide-btn').count(), 0);
      assert.equal(await pwaPage.getByTestId('nav-install-pwa-btn').count(), 0);

      // Reload inside fullscreen PWA: sessionStorage keeps standalone window identity
      await pwaPage.reload();
      await pwaPage.locator('.transcript [data-message-id]').first().waitFor();
      assert.equal(await pwaPage.getByTestId('nav-install-guide-btn').count(), 0);
      await pwaPage.keyboard.press('Control+k');
      await pwaPage.locator('[data-command-id="install-guide"]').click();
      await pwaPage
        .getByTestId('install-app-dialog')
        .getByText(/已作为独立应用运行/)
        .waitFor();
      await pwaPage.keyboard.press('Escape');
      await pwaPage.getByTestId('install-app-dialog').waitFor({ state: 'detached' });

      // Reparent back to browser tab: clears standalone window identity and restores install button
      await pwaPage.evaluate(() => {
        (window as unknown as { __setDisplayMode?: (m: string) => void }).__setDisplayMode?.(
          'browser',
        );
      });
      await pwaPage.getByTestId('nav-install-guide-btn').waitFor();

      // 3. Uninstalled normal browser tab in OS fullscreen MUST still show install entry
      const browserFullscreenCtx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      t.after(() => browserFullscreenCtx.close());
      await browserFullscreenCtx.addInitScript(() => {
        const origMatchMedia = window.matchMedia.bind(window);
        window.matchMedia = (query: string) => {
          const match = /^\(display-mode:\s*([a-z-]+)\)$/.exec(query);
          if (!match) return origMatchMedia(query);
          return {
            matches: match[1] === 'fullscreen',
            media: query,
            onchange: null,
            addEventListener() {},
            removeEventListener() {},
            addListener() {},
            removeListener() {},
            dispatchEvent: () => false,
          } as MediaQueryList;
        };
        Object.defineProperty(navigator, 'getInstalledRelatedApps', {
          configurable: true,
          value: async () => [],
        });
      });
      const browserFullscreenPage = await browserFullscreenCtx.newPage();
      await browserFullscreenPage.goto(thread);
      await browserFullscreenPage.locator('.transcript [data-message-id]').first().waitFor();
      await browserFullscreenPage.getByTestId('nav-install-guide-btn').waitFor();
      await browserFullscreenPage.evaluate(() => {
        const evt = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
          prompt(): Promise<void>;
          userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
        };
        evt.prompt = async () => {};
        evt.userChoice = Promise.resolve({ outcome: 'dismissed' });
        window.dispatchEvent(evt);
      });
      await browserFullscreenPage.getByTestId('nav-install-pwa-btn').waitFor();

      // 4. Cold fullscreen PWA & normal browser tab detect installed PWA via getInstalledRelatedApps
      //    and recover when uninstalled on visibilitychange or beforeinstallprompt.
      const relatedCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      t.after(() => relatedCtx.close());
      await relatedCtx.addInitScript((originBase: string) => {
        const w = window as unknown as { __relatedInstalled?: boolean };
        w.__relatedInstalled = true;
        const origMatchMedia = window.matchMedia.bind(window);
        window.matchMedia = (query: string) => {
          const match = /^\(display-mode:\s*([a-z-]+)\)$/.exec(query);
          if (!match) return origMatchMedia(query);
          return {
            matches: match[1] === 'fullscreen',
            media: query,
            onchange: null,
            addEventListener() {},
            removeEventListener() {},
            addListener() {},
            removeListener() {},
            dispatchEvent: () => false,
          } as MediaQueryList;
        };
        Object.defineProperty(navigator, 'getInstalledRelatedApps', {
          configurable: true,
          value: async () =>
            w.__relatedInstalled ? [{ platform: 'webapp', id: `${originBase}/` }] : [],
        });
      }, base);
      const relatedPage = await relatedCtx.newPage();
      await relatedPage.goto(thread);
      await relatedPage.locator('.transcript [data-message-id]').first().waitFor();
      await relatedPage.getByTestId('nav-install-guide-btn').waitFor({ state: 'detached' });
      assert.equal(await relatedPage.getByTestId('nav-install-pwa-btn').count(), 0);
      await relatedPage.keyboard.press('Control+k');
      await relatedPage.locator('[data-command-id="install-guide"]').click();
      await relatedPage
        .getByTestId('install-app-dialog')
        .getByText(/此设备已安装 AI Pier/)
        .waitFor();
      await relatedPage.keyboard.press('Escape');
      await relatedPage.getByTestId('install-app-dialog').waitFor({ state: 'detached' });

      // Simulate uninstall + tab returning to foreground: install entry reappears automatically
      await relatedPage.evaluate(() => {
        (window as unknown as { __relatedInstalled?: boolean }).__relatedInstalled = false;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await relatedPage.getByTestId('nav-install-guide-btn').waitFor();

      // 5. Cold fullscreen PWA on older Chromium (<140): launchQueue invocation marks window standalone
      const launchCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      t.after(() => launchCtx.close());
      await launchCtx.addInitScript(() => {
        const w = window as unknown as {
          launchQueue?: { setConsumer(fn: (params: { targetURL?: string }) => void): void };
          __launchConsumer?: (params: { targetURL?: string }) => void;
        };
        const origMatchMedia = window.matchMedia.bind(window);
        window.matchMedia = (query: string) => {
          const match = /^\(display-mode:\s*([a-z-]+)\)$/.exec(query);
          if (!match) return origMatchMedia(query);
          return {
            matches: match[1] === 'fullscreen',
            media: query,
            onchange: null,
            addEventListener() {},
            removeEventListener() {},
            addListener() {},
            removeListener() {},
            dispatchEvent: () => false,
          } as MediaQueryList;
        };
        Object.defineProperty(navigator, 'getInstalledRelatedApps', {
          configurable: true,
          value: async () => [],
        });
        Object.defineProperty(window, 'launchQueue', {
          configurable: true,
          value: {
            setConsumer(fn: (params: { targetURL?: string }) => void) {
              w.__launchConsumer = fn;
            },
          },
        });
      });
      const launchPage = await launchCtx.newPage();
      await launchPage.goto(thread);
      await launchPage.locator('.transcript [data-message-id]').first().waitFor();
      await launchPage.getByTestId('nav-install-guide-btn').waitFor();
      await launchPage.evaluate((url) => {
        (
          window as unknown as { __launchConsumer?: (p: { targetURL: string }) => void }
        ).__launchConsumer?.({ targetURL: url });
      }, base + '/');
      await launchPage.getByTestId('nav-install-guide-btn').waitFor({ state: 'detached' });
      await launchPage.keyboard.press('Control+k');
      await launchPage.locator('[data-command-id="install-guide"]').click();
      await launchPage
        .getByTestId('install-app-dialog')
        .getByText(/已作为独立应用运行/)
        .waitFor();
    },
  );

  await t.test(
    'launchQueue focus-existing handles desktop shortcuts in-place without reloading',
    async () => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      t.after(() => context.close());
      await context.addInitScript(() => {
        const w = window as unknown as {
          launchQueue?: { setConsumer(fn: (params: { targetURL?: string }) => void): void };
          __launchConsumer?: (params: { targetURL?: string }) => void;
        };
        const stub = {
          setConsumer(fn: (params: { targetURL?: string }) => void) {
            w.__launchConsumer = fn;
          },
        };
        if (w.launchQueue) {
          Object.defineProperty(w.launchQueue, 'setConsumer', {
            configurable: true,
            writable: true,
            value: stub.setConsumer,
          });
        } else {
          Object.defineProperty(window, 'launchQueue', {
            configurable: true,
            writable: true,
            value: stub,
          });
        }
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));

      await page.goto(thread);
      await page.locator('.transcript [data-message-id]').first().waitFor();
      const registeredConsumer = await page.evaluate(
        () =>
          typeof (window as unknown as { __launchConsumer?: unknown }).__launchConsumer ===
          'function',
      );
      assert.equal(registeredConsumer, true, 'initPwaRuntime must register launchQueue consumer');
      await page.evaluate(() => {
        (window as unknown as { __spaSentinel?: string }).__spaSentinel = 'alive';
      });

      // Bare start URL preserves open session without reloading
      await page.evaluate((url) => {
        (
          window as unknown as { __launchConsumer?: (p: { targetURL: string }) => void }
        ).__launchConsumer?.({ targetURL: url });
      }, base + '/');
      assert.equal(
        await page.evaluate(() => new URLSearchParams(location.hash.slice(1)).get('session')),
        id,
      );
      assert.equal(
        await page.evaluate(() => (window as unknown as { __spaSentinel?: string }).__spaSentinel),
        'alive',
      );

      // Settings shortcut navigates in-place and preserves session hash for Back
      await page.evaluate((url) => {
        (
          window as unknown as { __launchConsumer?: (p: { targetURL: string }) => void }
        ).__launchConsumer?.({ targetURL: url });
      }, base + '/?view=settings');
      await page.getByRole('searchbox', { name: '搜索设置' }).waitFor();
      assert.equal(
        await page.evaluate(() => new URLSearchParams(location.hash.slice(1)).get('session')),
        id,
      );
      assert.equal(
        await page.evaluate(() => (window as unknown as { __spaSentinel?: string }).__spaSentinel),
        'alive',
      );

      // New Session shortcut switches to console home composer in-place
      await page.evaluate((url) => {
        (
          window as unknown as { __launchConsumer?: (p: { targetURL: string }) => void }
        ).__launchConsumer?.({ targetURL: url });
      }, base + '/#compose=1');
      await page.getByTestId('home-composer').waitFor();
      assert.equal(
        await page.evaluate(() => (window as unknown as { __spaSentinel?: string }).__spaSentinel),
        'alive',
      );
      assert.deepEqual(errors, []);
    },
  );

  await t.test('examples showcase never registers SW or renders install UI', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    t.after(() => context.close());
    const page = await context.newPage();
    await page.goto(base + '/examples/?install=1');
    await page.locator('.nav-rail').waitFor();
    assert.equal(new URL(page.url()).search, '?install=1');
    assert.equal(await page.getByTestId('install-app-dialog').count(), 0);
    await page.evaluate(() => {
      const evt = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
        prompt(): Promise<void>;
        userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
      };
      evt.prompt = async () => {};
      evt.userChoice = Promise.resolve({ outcome: 'dismissed' });
      window.dispatchEvent(evt);
    });
    assert.equal(await page.getByTestId('nav-install-pwa-btn').count(), 0);
    assert.equal(await page.getByTestId('nav-install-guide-btn').count(), 0);
    await page.keyboard.press('Control+k');
    await page.getByTestId('command-palette-search').waitFor();
    assert.equal(
      await page.locator('[data-command-id^="install-"][data-plugin="host"]').count(),
      0,
    );
    const reg = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return null;
      return (await navigator.serviceWorker.getRegistration()) ?? null;
    });
    assert.equal(reg, null);
  });
});

async function checkInstallLayout(page: Page, width: 390 | 1440) {
  const dialog = page.getByTestId('install-app-dialog');
  for (const theme of ['light', 'dark']) {
    await page.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    const layout = await dialog.evaluate((el) => {
      const body = el.querySelector('.pwa-install-control')!;
      const rect = el.getBoundingClientRect();
      return {
        width: rect.width,
        height: rect.height,
        centered:
          rect.left * 2 + rect.width === innerWidth &&
          Math.abs(rect.top * 2 + rect.height - innerHeight) < 1,
        overflow: Math.max(
          document.documentElement.scrollWidth - innerWidth,
          el.scrollWidth - el.clientWidth,
          body.scrollWidth - body.clientWidth,
        ),
      };
    });
    assert.equal(layout.overflow, 0, theme + ' ' + width);
    assert.ok(layout.centered);
    assert.equal(layout.width, width === 390 ? 390 : 680);
    if (width === 390) assert.equal(layout.height, 844);
    else assert.ok(layout.height < 900);
    await page.screenshot({
      path: resolve('node_modules/.cache/mobile-pwa', `install-${width}-${theme}.png`),
    });
  }
}

test('Install dialog detects untrusted HTTPS certificate and guides one-click Local Root CA download', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-pc-pwa-ca-'));
  const stateDir = join(dir, 'state');
  await mkdir(stateDir, { mode: 0o700 });

  const srv = createNetServer();
  await new Promise<void>((resolveListen, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolveListen());
  });
  const tlsAddr = srv.address();
  assert.ok(tlsAddr && typeof tlsAddr === 'object');
  const tlsPort = tlsAddr.port;
  await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));

  let hubPort = 0;
  const lanTls = new LanTlsManager({
    stateDir,
    defaultPort: tlsPort,
    getTargetPort: () => hubPort,
    detectIp: () => '127.0.0.1',
  });
  const journal = new SendJournal(stateDir);
  const store = new DevicesStore(stateDir, 'pwa-ca-hub');
  const hub = new DeviceHub(store, createHubPublicPinResolver({ lanTls }));
  const service = new PierService([], () => true);
  const server = buildServer({
    service,
    journal,
    hub,
    lanTls,
    webRoot: resolve('apps/web/dist'),
  });
  await server.listen({ host: '127.0.0.1', port: 0 });
  const addr = server.server.address();
  assert.ok(addr && typeof addr === 'object');
  hubPort = addr.port;
  const exposed = await lanTls.enable({ host: '127.0.0.1', port: tlsPort });
  assert.equal(exposed.caAvailable, true);
  assert.ok(exposed.pin);

  // Chromium's Service Worker fetch needs the fixture's certificate trusted too.
  const spki = Buffer.from(exposed.pin, 'base64url').toString('base64');
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    args: [`--ignore-certificate-errors-spki-list=${spki}`],
  });
  t.after(async () => {
    await browser.close();
    await lanTls.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const pendingCert = () => localStorage.getItem('ai-pier.pwa.cert-untrusted');
  await t.test('a fresh phone opens the guide once after login unless installed', async () => {
    const phone = await browser.newPage({
      viewport: { width: 390, height: 844 },
      userAgent: 'Android 14 Chrome/131',
    });
    phone.setDefaultTimeout(8000);
    const dialog = phone.getByTestId('install-app-dialog');
    const password = journal.generatedPassword();
    assert.ok(password);
    await phone.goto(`${exposed.origin}/?install=1`);
    await phone.getByLabel('工作区密码').fill(password);
    await phone.waitForFunction(() => navigator.serviceWorker.ready);
    assert.equal(phone.url(), `${exposed.origin}/?install=1`);
    assert.equal(await dialog.count(), 0);
    assert.equal(await phone.evaluate(pendingCert), null);
    await phone.evaluate(() => history.replaceState({ fromGuide: true }, ''));
    await phone.getByRole('button', { name: '登录', exact: true }).click();
    await dialog.waitFor();
    assert.equal(phone.url(), `${exposed.origin}/`);
    assert.equal(await dialog.getByTestId('pwa-just-trusted').count(), 0);
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await phone.waitForFunction(() => !history.state?.pierOverlay);
    assert.deepEqual(await phone.evaluate(() => history.state), { fromGuide: true });
    await phone.reload();
    await phone.getByTestId('mobile-tab-more').waitFor();
    assert.equal(await dialog.count(), 0);

    await phone.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', { value: true });
    });
    await phone.goto(`${exposed.origin}/?install=1&keep=yes#more=1`);
    await phone.waitForURL(`${exposed.origin}/?keep=yes#more=1`);
    await phone.getByTestId('mobile-more-page').waitFor();
    assert.equal(await dialog.count(), 0);
    await phone.close();
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: true,
  });
  t.after(() => context.close());
  await context.addInitScript(() => {
    const copied: string[] = [];
    (window as unknown as { __copiedTexts?: string[] }).__copiedTexts = copied;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
    if ('serviceWorker' in navigator) {
      Object.defineProperty(navigator.serviceWorker, 'register', {
        configurable: true,
        value: () =>
          localStorage.getItem('test-sw-trusted')
            ? Promise.resolve({})
            : Promise.reject(
                new DOMException(
                  'Failed to register a ServiceWorker: An SSL certificate error occurred when fetching the script.',
                  'SecurityError',
                ),
              ),
      });
    }
  });
  const page = await context.newPage();
  await page.goto(`${exposed.origin}/#token=${journal.token}`);
  const nav = page.getByTestId('nav-install-guide-btn');
  await nav.locator('.rail-btn-dot.is-warn').waitFor();
  await page.getByTestId('command-palette-trigger').click();
  await page.locator('[data-command-id="install-guide"]').waitFor();
  await page.keyboard.press('Escape');
  await nav.click();

  const status = page.getByTestId('install-app-dialog');
  await status.waitFor();
  assert.equal(await status.getAttribute('data-status'), 'cert-untrusted');
  const guide = status.getByTestId('install-lan-ca-guide');
  await guide.getByTestId('lan-ca-guide-body').waitFor();
  assert.equal(await guide.getAttribute('data-guide-status'), 'managed');
  assert.ok(exposed.caFingerprint);
  const tag = exposed.caFingerprint.replaceAll(':', '').slice(0, 8).toLowerCase();
  const desktopFilename = `ai-pier-root-ca-${tag}.crt`;
  const noCertificateDetails =
    /SHA-256|指纹|短标识|Local Root CA|pier expose lan ca|(?:[0-9a-f]{2}:){31}[0-9a-f]{2}|\b[0-9a-f]{8}\b/i;
  assert.doesNotMatch(
    (await status.textContent())!.replaceAll(desktopFilename, ''),
    noCertificateDetails,
  );
  assert.equal(await status.getByRole('heading').innerText(), '安装 AI Pier');
  assert.match(await guide.innerText(), /还差 1 步/);
  assert.equal(
    await status.getByText('装到手机', { exact: true }).count(),
    0,
    'loopback has no QR port',
  );
  await checkInstallLayout(page, 1440);
  const picker = guide.getByTestId('lan-ca-picker');
  const defaultOS = await page.evaluate(() => navigator.platform);
  assert.match(
    await picker.innerText(),
    /Win/.test(defaultOS) ? /^Windows/ : /Mac/.test(defaultOS) ? /^macOS/ : /^Linux/,
  );
  assert.equal(await picker.getAttribute('aria-expanded'), 'false');
  assert.equal(await guide.locator('[data-testid^="lan-ca-tab-"]').count(), 0);
  await picker.click();
  assert.equal(await guide.locator('[data-testid^="lan-ca-tab-"]').count(), 3);
  await guide.getByTestId('lan-ca-tab-macos').click();
  assert.equal(await picker.innerText(), 'macOS · 切换系统 ▾');
  assert.equal(await picker.getAttribute('aria-expanded'), 'false');
  assert.equal(await guide.locator('.lan-ca-step').count(), 3);
  assert.equal(await guide.locator('.lan-ca-step.is-primary .lan-ca-number').innerText(), '1');
  assert.equal(await guide.locator('details').getAttribute('open'), null);
  await guide.locator('summary').click();
  assert.match(await guide.innerText(), /将命令中的下载路径替换为实际保存位置/);
  assert.doesNotMatch(await guide.innerText(), /\(1\)\.crt/);
  const command = guide.getByTestId('lan-ca-cmd-code');
  assert.equal(await command.textContent(), getLanCaTrustCommand('macos', desktopFilename));

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    guide.getByTestId('download-lan-ca-btn').click(),
  ]);
  assert.equal(download.suggestedFilename(), desktopFilename);
  const dlPath = await download.path();
  assert.ok(dlPath);
  const cert = new X509Certificate(await readFile(dlPath, 'utf8'));
  assert.equal(cert.ca, true);
  assert.equal(cert.fingerprint256, exposed.caFingerprint);
  await guide.getByTestId('lan-ca-download-ok').waitFor();
  const copiedAfterMacDownload = await page.evaluate(
    () => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ?? [],
  );
  assert.equal(
    copiedAfterMacDownload.at(-1),
    getLanCaTrustCommand('macos', download.suggestedFilename()),
  );
  assert.equal(await command.textContent(), copiedAfterMacDownload.at(-1));

  assert.equal(await guide.locator('.is-done .lan-ca-number').innerText(), '✓');
  assert.match(await guide.getByTestId('download-lan-ca-btn').innerText(), /已下载并复制/);
  assert.equal(await guide.locator('.lan-ca-step.is-primary .lan-ca-number').innerText(), '2');

  // A previous download must not mark a different system's command as copied.
  await picker.click();
  await guide.getByTestId('lan-ca-tab-windows').click();
  assert.equal(await guide.getByTestId('lan-ca-download-ok').count(), 0);
  assert.match(await guide.innerText(), /终端（管理员）/);
  assert.equal(await command.textContent(), getLanCaTrustCommand('windows', desktopFilename));
  await guide.getByTestId('copy-lan-ca-cmd-btn').click();
  assert.equal(
    await page.evaluate(() =>
      (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.at(-1),
    ),
    getLanCaTrustCommand('windows', desktopFilename),
  );

  await picker.click();
  await guide.getByTestId('lan-ca-tab-linux').click();
  assert.equal(await command.textContent(), getLanCaTrustCommand('linux', desktopFilename));
  await guide.getByTestId('copy-lan-ca-cmd-btn').click();
  assert.equal(
    await page.evaluate(() =>
      (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.at(-1),
    ),
    getLanCaTrustCommand('linux', desktopFilename),
  );

  assert.equal(
    await command.evaluate(
      (el) => el.scrollHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1,
    ),
    true,
  );
  assert.equal(
    await guide
      .getByTestId('copy-lan-ca-cmd-btn')
      .evaluate((el) => getComputedStyle(el).whiteSpace),
    'nowrap',
  );
  const mobile = await context.newPage();
  mobile.setDefaultTimeout(8000);
  await mobile.setViewportSize({ width: 390, height: 844 });
  await mobile.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Android 14; HONOR Chrome/131 EdgA/131',
    });
  });
  await mobile.goto(`${exposed.origin}/#token=${journal.token}`);
  await mobile.getByTestId('mobile-tab-more').click();
  const entry = mobile.getByTestId('mobile-install-guide-btn');
  await entry.getByText(/需先完成 1 次安全授权/).waitFor();
  assert.equal(await entry.locator('strong').innerText(), '安装到手机桌面');
  assert.doesNotMatch(await entry.innerText(), /去设置/);
  for (const theme of ['light', 'dark']) {
    await mobile.evaluate((value) => {
      document.documentElement.dataset.theme = value;
    }, theme);
    assert.ok(
      await entry.evaluate(
        (el) =>
          el.getBoundingClientRect().top < innerHeight / 2 &&
          el.scrollWidth <= el.clientWidth &&
          document.documentElement.scrollWidth === innerWidth,
      ),
    );
  }
  const moreUrl = mobile.url();
  const group = mobile.getByTestId('install-app-dialog');
  await entry.click();
  await group.getByTestId('lan-ca-steps-android').waitFor();
  assert.equal(mobile.url(), moreUrl);
  assert.equal(await mobile.locator('.settings-page').count(), 0);
  assert.equal(await group.getByRole('heading').innerText(), '安装 AI Pier');
  await mobile.waitForFunction(() => history.state?.pierOverlay === 'install');
  await mobile.goBack();
  await group.waitFor({ state: 'detached' });
  assert.equal(mobile.url(), moreUrl);
  await entry.click();
  await group.getByRole('button', { name: '关闭', exact: true }).click();
  await group.waitFor({ state: 'detached' });
  await mobile.waitForFunction(() => !history.state?.pierOverlay);
  assert.equal(mobile.url(), moreUrl);

  // The handoff replaces Devices in history. One Back must reveal More.
  await mobile.getByTestId('mobile-more-page').getByRole('button', { name: /设备/ }).click();
  await mobile.waitForFunction(() => history.state?.pierOverlay === 'devices');
  await mobile.getByTestId('devices-open-install-guide').click();
  await group.getByTestId('lan-ca-steps-android').waitFor();
  assert.equal(await mobile.locator('.devices-panel').count(), 0);
  await mobile.waitForFunction(() => history.state?.pierOverlay === 'install');
  await mobile.goBack();
  await group.waitFor({ state: 'detached' });
  assert.equal(await mobile.evaluate(() => history.state?.pierOverlay), undefined);
  assert.equal(mobile.url(), moreUrl);
  await entry.click();
  await group.getByTestId('lan-ca-steps-android').waitFor();
  await checkInstallLayout(mobile, 390);
  const model = group.getByTestId('lan-ca-picker');
  assert.equal(await model.innerText(), '华为 / 荣耀 ▾');
  assert.equal(await model.getAttribute('aria-expanded'), 'false');
  assert.doesNotMatch((await group.textContent())!, noCertificateDetails);
  assert.equal(await group.locator('.lan-ca-mobile section').count(), 3);
  assert.equal(await group.getByText('装到手机', { exact: true }).count(), 0);
  for (const [id, menu] of [
    ['xiaomi', '更多设置'],
    ['huawei', '从存储设备安装'],
    ['oppo', '凭据存储'],
    ['vivo', 'OriginOS'],
    ['samsung', '从设备存储空间安装'],
    ['stock', '更多安全与隐私'],
  ]) {
    await model.click();
    assert.equal(await group.locator('.lan-ca-options button').count(), 7);
    await group.getByTestId('lan-ca-brand-' + id).click();
    assert.equal(await model.getAttribute('aria-expanded'), 'false');
    assert.ok((await group.getByTestId('lan-ca-android-path').innerText()).includes(menu));
    await group.getByTestId('copy-lan-ca-search-btn').click();
    assert.equal(
      await mobile.evaluate(() =>
        (window as unknown as { __copiedTexts: string[] }).__copiedTexts.at(-1),
      ),
      id === 'huawei' ? '从存储设备安装' : 'CA 证书',
    );
  }
  const [cer] = await Promise.all([
    mobile.waitForEvent('download'),
    group.getByTestId('download-lan-ca-cer-btn').click(),
  ]);
  assert.equal(cer.suggestedFilename(), 'ai-pier-root-ca.cer');
  assert.deepEqual(await readFile(await cer.path()), cert.raw);
  await model.click();
  await group.getByTestId('lan-ca-tab-ios').click();
  assert.equal(await model.innerText(), 'iPhone ▾');
  assert.equal(await group.locator('[data-testid="lan-ca-steps-ios"] section').count(), 3);
  assert.match(await group.innerText(), /必做 · 容易漏/);
  assert.doesNotMatch((await group.textContent())!, noCertificateDetails);
  for (const [testId, suffix] of [
    ['download-lan-ca-mobileconfig-btn', 'mobileconfig'],
    ['download-lan-ca-btn', 'crt'],
  ]) {
    const [download, request] = await Promise.all([
      mobile.waitForEvent('download', { timeout: 8000 }),
      mobile.waitForRequest((req) => req.url().includes('/ca-ticket/'), { timeout: 8000 }),
      group.getByTestId(testId).click(),
    ]);
    assert.ok(request.isNavigationRequest());
    assert.equal(request.headers().authorization, undefined);
    assert.equal(new URL(request.url()).origin, exposed.origin);
    assert.equal(download.url(), request.url());
    assert.equal(download.suggestedFilename(), 'ai-pier-root-ca.' + suffix);
    const bytes = await readFile(await download.path());
    if (suffix === 'mobileconfig') {
      assert.match(bytes.toString(), /com\.apple\.security\.root/);
    } else assert.equal(new X509Certificate(bytes).fingerprint256, exposed.caFingerprint);
  }
  await mobile.evaluate(() => localStorage.setItem('test-sw-trusted', '1'));
  await mobile.reload();
  await group.getByTestId('pwa-just-trusted').waitFor();
  await entry.getByText(/固定到手机主屏幕/).waitFor();
  assert.match(await group.innerText(), /添加到手机/);
  assert.equal(await group.getByTestId('download-lan-ca-btn').count(), 0);
  await group.getByTestId('toggle-lan-ca-guide-btn').click();
  await group.getByTestId('download-lan-ca-btn').waitFor();
  await group.getByTestId('pwa-just-trusted').getByRole('button').click();
  assert.equal(await mobile.evaluate(pendingCert), null);
  await mobile.reload();
  await entry.getByText(/固定到手机主屏幕/).waitFor();
  assert.equal(await group.count(), 0);
  await entry.click();
  await group.getByTestId('toggle-lan-ca-guide-btn').waitFor();
  assert.equal(await group.getByTestId('pwa-just-trusted').count(), 0);

  // System Back closes via the mobile overlay stack instead of the dialog's close button.
  await mobile.evaluate(() => localStorage.removeItem('test-sw-trusted'));
  await mobile.reload();
  await entry.getByText(/需先完成 1 次安全授权/).waitFor();
  await mobile.evaluate(() => localStorage.setItem('test-sw-trusted', '1'));
  await mobile.reload();
  await group.getByTestId('pwa-just-trusted').waitFor();
  await mobile.goBack();
  await group.waitFor({ state: 'detached' });
  assert.equal(await mobile.evaluate(pendingCert), null);
  await mobile.evaluate(() => localStorage.removeItem('test-sw-trusted'));
  await mobile.close();

  // Simulate the SW certificate signal separately from failed event handshakes on a phone.
  const phone = await context.newPage();
  phone.setDefaultTimeout(10_000);
  await phone.clock.install();
  await phone.setViewportSize({ width: 390, height: 844 });
  await phone.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Android' });
    Object.defineProperty(navigator, 'standalone', { value: true });
  });
  let attempts = 0;
  let mode: 'down' | 'ready' | 'denied' = 'down';
  const requests: URL[] = [];
  await phone.route('**/api/events*', (route) => {
    attempts++;
    requests.push(new URL(route.request().url()));
    if (mode === 'down') return route.abort('failed');
    if (mode === 'denied') return route.fulfill({ status: 403 });
    return route.continue();
  });
  await phone.goto(`${exposed.origin}/#token=${journal.token}`);
  const banner = phone.getByTestId('connection-banner');
  const help = banner.getByTestId('connection-ca-help');
  await help.waitFor();
  assert.ok(attempts >= 2);
  await help.click();
  await banner.getByTestId('lan-ca-steps-android').waitFor();
  assert.doesNotMatch(await banner.innerText(), noCertificateDetails);
  assert.doesNotMatch(
    await banner.innerText(),
    /安装到电脑 \/ 手机/,
    'loopback has no QR endpoint',
  );
  assert.ok(await banner.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  const [mobileCa] = await Promise.all([
    phone.waitForEvent('download'),
    banner.getByTestId('download-lan-ca-btn').click(),
  ]);
  assert.equal(mobileCa.suggestedFilename(), 'ai-pier-root-ca.crt');
  assert.equal(
    new X509Certificate(await readFile(await mobileCa.path())).fingerprint256,
    exposed.caFingerprint,
  );

  mode = 'ready';
  await banner.getByTestId('connection-banner-retry').click();
  await banner.waitFor({ state: 'detached' });
  const beforeWake = attempts;
  mode = 'denied';
  const wake = () =>
    phone.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
    });
  await phone.clock.fastForward(60_000);
  await wake();
  await banner.getByText(/实时连接授权已失效/).waitFor();
  assert.equal(attempts, beforeWake + 1);
  assert.ok(requests.at(-1)?.searchParams.has('after'));
  assert.equal(await help.count(), 0);
  await phone.clock.fastForward(60_000);
  await wake();
  await phone.clock.fastForward(1500);
  assert.equal(attempts, beforeWake + 1, 'auth failure must stop wake and backoff retries');
  await phone.close();

  // P1-3 regression: an unrelated external HTTPS reverse proxy must NEVER guide trusting Pier's Root CA,
  // neither while built-in LAN HTTPS is active on another origin nor after built-in LAN HTTPS is disabled.
  const proxyCertDir = join(dir, 'external-proxy-tls');
  const proxyCert = await ensureLanCertificate(proxyCertDir, '127.0.0.1');
  const externalProxy = createHttpsServer(
    { key: proxyCert.keyPem, cert: proxyCert.chainPem },
    (req, res) => {
      const upstream = httpRequest(
        {
          host: '127.0.0.1',
          port: hubPort,
          method: req.method,
          path: req.url,
          headers: {
            ...req.headers,
            host: req.headers.host ?? '127.0.0.1',
            'x-forwarded-proto': 'https',
            'x-forwarded-host': req.headers.host ?? '127.0.0.1',
          },
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    },
  );
  await new Promise<void>((resolveListen, reject) => {
    externalProxy.once('error', reject);
    externalProxy.listen(0, '127.0.0.1', () => resolveListen());
  });
  t.after(() => new Promise<void>((resolveClose) => externalProxy.close(() => resolveClose())));
  const proxyAddr = externalProxy.address();
  assert.ok(proxyAddr && typeof proxyAddr === 'object');
  const externalProxyOrigin = `https://127.0.0.1:${proxyAddr.port}`;

  // Case A: external reverse proxy while built-in LAN HTTPS is still active on a different port
  const proxyPage = await context.newPage();
  await proxyPage.route('**/api/events*', (route) => route.abort('failed'));
  await proxyPage.goto(`${externalProxyOrigin}/#token=${journal.token}`);
  await proxyPage.getByTestId('nav-install-guide-btn').click();
  await proxyPage.getByTestId('install-lan-ca-guide').getByTestId('lan-ca-external-note').waitFor();
  const proxyGuide = proxyPage.getByTestId('install-lan-ca-guide');
  assert.equal(await proxyGuide.getByTestId('download-lan-ca-btn').count(), 0);
  assert.equal(await proxyGuide.getByTestId('lan-ca-picker').count(), 0);
  assert.equal(await proxyGuide.getByTestId('copy-lan-ca-cmd-btn').count(), 0);
  assert.equal(await proxyPage.getByText('装到手机', { exact: true }).count(), 0);
  await proxyPage.keyboard.press('Escape');
  const proxyBanner = proxyPage.getByTestId('connection-banner');
  await proxyBanner.getByTestId('connection-ca-help').click();
  await proxyBanner.getByTestId('lan-ca-external-note').waitFor();
  assert.equal(await proxyBanner.getByTestId('download-lan-ca-btn').count(), 0);
  assert.doesNotMatch(await proxyBanner.innerText(), /安装到电脑 \/ 手机/);
  // A trusted external HTTPS proxy also must not be misidentified as the managed LAN listener.
  await proxyPage.evaluate(() => localStorage.setItem('test-sw-trusted', '1'));
  await proxyPage.reload();
  const proxyInstall = proxyPage.getByTestId('install-app-dialog');
  await proxyInstall.getByTestId('pwa-just-trusted').waitFor();
  assert.equal(await proxyInstall.getAttribute('data-status'), 'manual');
  assert.equal(await proxyPage.getByTestId('download-lan-ca-btn').count(), 0);
  assert.equal(await proxyPage.getByText('装到手机', { exact: true }).count(), 0);
  await proxyPage.keyboard.press('Escape');
  await proxyInstall.waitFor({ state: 'detached' });
  assert.equal(await proxyPage.evaluate(pendingCert), null);
  await proxyPage.reload();
  await proxyPage.getByTestId('nav-install-guide-btn').waitFor();
  assert.equal(await proxyInstall.count(), 0);
  await proxyPage.evaluate(() => localStorage.removeItem('test-sw-trusted'));

  // A failed devices query cannot turn an unknown origin into a managed download.
  await proxyPage.route('**/api/devices', (route) => route.abort('failed'));
  await proxyPage.reload();
  await proxyPage.getByTestId('nav-install-guide-btn').click();
  await proxyGuide.getByTestId('lan-ca-unknown-note').waitFor({ timeout: 8000 });
  assert.doesNotMatch(await proxyGuide.innerText(), noCertificateDetails);
  assert.equal(await proxyGuide.getByRole('button').count(), 0);
  assert.equal(await proxyPage.getByText('装到手机', { exact: true }).count(), 0);
  await proxyPage.close();

  // Case B: built-in LAN HTTPS disabled (CA remains on disk), external reverse proxy still hides Pier CA
  await lanTls.disable();
  const disabledProxyPage = await context.newPage();
  await disabledProxyPage.goto(`${externalProxyOrigin}/#token=${journal.token}`);
  await disabledProxyPage.getByTestId('nav-install-guide-btn').click();
  await disabledProxyPage
    .getByTestId('install-lan-ca-guide')
    .getByTestId('lan-ca-external-note')
    .waitFor();
  const disabledProxyGuide = disabledProxyPage.getByTestId('install-lan-ca-guide');
  assert.equal(await disabledProxyGuide.getByTestId('download-lan-ca-btn').count(), 0);
  assert.equal(await disabledProxyGuide.getByTestId('lan-ca-picker').count(), 0);
  assert.equal(await disabledProxyGuide.getByTestId('copy-lan-ca-cmd-btn').count(), 0);
});

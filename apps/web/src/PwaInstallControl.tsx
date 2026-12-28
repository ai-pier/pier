import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import { useLocale } from './i18n.tsx';
import { LanCaTrustGuide } from './LanCaTrustGuide.tsx';
import { MobileCaQrCard } from './MobileCaQrCard.tsx';
import {
  dismissTrustedCert,
  resolveLanCaStatus,
  type PwaInstallController,
  type PwaInstallTarget,
} from './pwa-install.ts';

function ManualInstallHint({ pwa }: { pwa: PwaInstallController }) {
  const { pick } = useLocale();
  if (pwa.clientPlatform === 'ios') {
    return pick(
      '用 Safari 打开工作区，点底部「分享 ↑ → 添加到主屏幕」，再点「添加」。',
      'Open the workspace in Safari and tap Share → Add to Home Screen → Add.',
    );
  }
  if (pwa.clientPlatform === 'android') {
    if (pwa.mobileBrowser === 'edge')
      return pick('点 Edge 底部「≡ → 添加到手机」。', 'In Edge, tap ≡ → Add to phone.');
    if (pwa.mobileBrowser === 'chrome')
      return pick(
        '点 Chrome 右上角「⋮ → 安装应用」或「添加到主屏幕」。',
        'In Chrome, tap ⋮ → Install app or Add to Home screen.',
      );
    return pick(
      '打开浏览器底部菜单，选择「添加到主屏幕」或「添加到桌面」。',
      'In the bottom browser menu, choose Add to Home screen or Add to desktop.',
    );
  }
  if (pwa.browserHint === 'safari-macos')
    return pick(
      '在 Safari 菜单栏选择「文件 → 添加到程序坞」。',
      'In Safari, choose File → Add to Dock.',
    );
  return pick(
    '点浏览器地址栏右侧的安装图标，或在 Chrome / Edge 菜单中选择「安装 AI Pier」。',
    'Click the install icon in the address bar or choose “Install AI Pier” from the Chrome or Edge menu.',
  );
}

export function PwaInstallControl({
  pwa,
  client,
  initialTarget = 'local',
  inDialog,
}: {
  pwa: PwaInstallController;
  client: PierClient;
  initialTarget?: PwaInstallTarget;
  inDialog?: boolean;
}) {
  const { pick } = useLocale();
  const devicesQuery = useQuery({
    queryKey: ['devices'],
    queryFn: ({ signal }) => client.devices({ signal }),
    retry: false,
  });
  const lanExposure = devicesQuery.data?.lanExposure;
  const [target, setTarget] = useState(initialTarget);
  const [qrScope, setQrScope] = useState<string | null>(null);
  const mobile = pwa.clientPlatform === 'android' || pwa.clientPlatform === 'ios';
  const untrusted = pwa.status === 'cert-untrusted';
  const embedded = pwa.mobileBrowser === 'in-app';
  const guideStatus = resolveLanCaStatus({
    loading: devicesQuery.isPending,
    error: devicesQuery.isError,
    lanExposure,
    // The HTTP workspace can provision the separate LAN listener, just like Devices.
    currentOrigin: location.protocol === 'http:' ? lanExposure?.origin : location.origin,
  });
  const managed = guideStatus === 'managed';
  const canScan = !mobile && managed && lanExposure?.active && lanExposure.caDownloadAvailable;
  const activeQrScope = canScan ? `${lanExposure.origin}:${lanExposure.caFingerprint}` : null;
  const scanning = activeQrScope !== null && target === 'phone';

  // A failed refetch cannot invalidate a link already open on the phone.
  if (devicesQuery.isSuccess && activeQrScope !== qrScope) {
    if (scanning) setQrScope(activeQrScope);
    else if (qrScope) setQrScope(null);
  }

  if (pwa.status === 'unavailable') return null;
  return (
    <div className={'pwa-install-control' + (inDialog ? ' install-app-body' : '')}>
      {embedded && (
        <div className="lan-ca-strip is-warm" role="note">
          {pick(
            '请点右上角「⋯」，在系统浏览器中打开后再继续 ↗',
            'Tap ⋯ at the top right to continue in your system browser ↗',
          )}
        </div>
      )}
      {canScan && (
        <div className="pwa-target" role="group" aria-label={pick('选择安装目标', 'Install on')}>
          <button type="button" aria-pressed={!scanning} onClick={() => setTarget('local')}>
            {pick('装到这台电脑', 'This computer')}
          </button>
          <button type="button" aria-pressed={scanning} onClick={() => setTarget('phone')}>
            {pick('装到手机', 'Phone')}
          </button>
        </div>
      )}
      {qrScope && (
        <div hidden={!scanning}>
          <MobileCaQrCard key={qrScope} active={scanning} client={client} />
        </div>
      )}
      <div className="pwa-local" hidden={scanning}>
        {pwa.justTrustedCert && (
          <div className="lan-ca-strip is-trusted" role="status" data-testid="pwa-just-trusted">
            {pick(
              '✓ 证书已受信任，现在可以安装了。',
              '✓ Certificate trusted. You can now install AI Pier.',
            )}
            <button type="button" className="lan-ca-quiet" onClick={dismissTrustedCert}>
              {pick('知道了', 'Dismiss')}
            </button>
          </div>
        )}
        {pwa.status === 'installed' && (
          <div className="lan-ca-strip is-trusted" role="status">
            {pwa.runningStandalone
              ? pick('✓ 已作为独立应用运行', '✓ Running as a standalone app')
              : pick('✓ 此设备已安装 AI Pier', '✓ AI Pier is installed on this device')}
          </div>
        )}
        {!mobile && target === 'phone' && !canScan && !devicesQuery.isPending && (
          <div className="pwa-install-hint">
            {pick(
              '当前无法扫码。请在手机浏览器登录工作区，点「更多」顶部的安装卡片。',
              'QR setup is unavailable. Sign in on your phone and tap the install card at the top of More.',
            )}
          </div>
        )}
        {pwa.status === 'prompt-ready' && (
          <button
            type="button"
            className="pwa-install-btn"
            data-testid="install-pwa-btn"
            disabled={pwa.prompting}
            onClick={() => void pwa.install()}
          >
            {pwa.prompting
              ? pick('正在打开安装窗口…', 'Opening install prompt…')
              : pick('安装 AI Pier', 'Install AI Pier')}
          </button>
        )}
        {pwa.status === 'insecure' && (
          <div className="lan-ca-strip is-warm">
            {pick(
              '请使用 HTTPS 或本机地址 127.0.0.1 打开工作区，再安装应用。',
              'Open the workspace over HTTPS or at 127.0.0.1 to install AI Pier.',
            )}
          </div>
        )}
        {pwa.status === 'manual' && !embedded && (
          <div className="pwa-install-hint">
            {pwa.lastOutcome === 'dismissed' && pick('已取消安装。', 'Install dismissed. ')}
            <ManualInstallHint pwa={pwa} />
          </div>
        )}
        {(untrusted || managed) && (
          <LanCaTrustGuide
            key={pwa.status}
            client={client}
            lanExposure={lanExposure}
            guideStatus={guideStatus}
            defaultPlatform={pwa.clientPlatform}
            defaultAndroidBrand={pwa.androidBrand}
            defaultExpanded={untrusted}
          />
        )}
      </div>
    </div>
  );
}

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import { BrandMark } from './AgentLogo.tsx';
import { useLocale } from './i18n.tsx';
import { LanCaTrustGuide } from './LanCaTrustGuide.tsx';
import { MobileCaQrCard } from './MobileCaQrCard.tsx';
import {
  dismissTrustedCert,
  resolveSettingsLanCaStatus,
  type PwaInstallController,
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
}: {
  pwa: PwaInstallController;
  client?: PierClient;
}) {
  const { pick } = useLocale();
  const devicesQuery = useQuery({
    queryKey: ['devices'],
    queryFn: ({ signal }) => client!.devices({ signal }),
    enabled: Boolean(client),
    retry: false,
  });
  const lanExposure = devicesQuery.data?.lanExposure;
  const [phone, setPhone] = useState(false);
  const mobile = pwa.clientPlatform === 'android' || pwa.clientPlatform === 'ios';
  const untrusted = pwa.status === 'cert-untrusted';
  const embedded = pwa.mobileBrowser === 'in-app';
  const guideStatus = resolveSettingsLanCaStatus({
    loading: Boolean(client) && devicesQuery.isPending,
    error: devicesQuery.isError,
    lanExposure,
    // HTTP settings can provision the separate LAN listener, just like Devices.
    currentOrigin: location.protocol === 'http:' ? lanExposure?.origin : location.origin,
  });
  const managed = guideStatus === 'managed' && !!client;
  const canScan = !mobile && managed && lanExposure?.active && lanExposure.caDownloadAvailable;
  const scanning = canScan && phone;
  const mobileGuide = mobile && untrusted && managed;

  if (pwa.status === 'unavailable') return null;
  return (
    <div
      className={'pwa-install-control' + (mobileGuide ? ' is-mobile-guide' : '')}
      data-testid="settings-pwa-status"
      data-status={pwa.status}
    >
      {embedded && (
        <div className="lan-ca-strip is-warm" role="note">
          {pick(
            '请点右上角「⋯」，在系统浏览器中打开后再继续 ↗',
            'Tap ⋯ at the top right to continue in your system browser ↗',
          )}
        </div>
      )}
      {!mobileGuide && (
        <div className="pwa-install-head">
          <div className="pwa-brand">
            <BrandMark size={38} />
            <div>
              <h2>{pick('安装 AI Pier 独立应用', 'Install AI Pier')}</h2>
              <span>
                {pick(
                  '像原生 App 一样固定到桌面或手机主屏幕，并支持系统消息推送',
                  'Pin AI Pier to your desktop or Home Screen and get notifications.',
                )}
              </span>
            </div>
          </div>
          {canScan && (
            <div
              className="pwa-target"
              role="group"
              aria-label={pick('选择安装目标', 'Install on')}
            >
              <button type="button" aria-pressed={!phone} onClick={() => setPhone(false)}>
                {pick('装到这台电脑', 'This computer')}
              </button>
              <button type="button" aria-pressed={phone} onClick={() => setPhone(true)}>
                {pick('装到手机', 'Phone')}
              </button>
            </div>
          )}
        </div>
      )}
      {scanning && (
        <MobileCaQrCard
          key={lanExposure.origin + ':' + lanExposure.caFingerprint}
          client={client}
          autoGenerate
        />
      )}
      <div className="pwa-local" hidden={scanning}>
        {pwa.justTrustedCert && (
          <div className="lan-ca-strip is-trusted" role="status" data-testid="pwa-just-trusted">
            {pick(
              '✓ 证书已受信任，现在可以安装了。',
              '✓ Certificate trusted. You can now install AI Pier.',
            )}
            <button type="button" className="lan-ca-quiet" onClick={dismissTrustedCert}>
              {pick('关闭', 'Dismiss')}
            </button>
          </div>
        )}
        {pwa.status === 'installed' && (
          <div className="lan-ca-strip is-trusted" role="status">
            {pick('✓ 已作为独立应用运行', '✓ Running as a standalone app')}
          </div>
        )}
        {pwa.status === 'prompt-ready' && (
          <button
            type="button"
            className="pwa-install-btn"
            data-testid="settings-install-pwa-btn"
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
        {(untrusted || (managed && pwa.status === 'manual')) && (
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

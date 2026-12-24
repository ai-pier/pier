import { useQuery } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import { LanCaTrustGuide } from './LanCaTrustGuide.tsx';
import { MobileCaQrCard } from './MobileCaQrCard.tsx';
import { dismissTrustedCert, type PwaInstallController } from './pwa-install.ts';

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
      '打开浏览器底部菜单，选择「添加到主屏幕」或「添加到桌面」。找不到时可用 Chrome 打开工作区。',
      'In the bottom browser menu, choose Add to Home screen or Add to desktop. If missing, open the workspace in Chrome.',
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
  const untrusted = pwa.status === 'cert-untrusted';
  const managed =
    client &&
    !devicesQuery.isError &&
    lanExposure?.active &&
    lanExposure.caAvailable &&
    (location.protocol === 'http:' || lanExposure.origin === location.origin);
  const embedded = pwa.mobileBrowser === 'in-app';
  const mobile = pwa.clientPlatform === 'android' || pwa.clientPlatform === 'ios';

  if (pwa.status === 'unavailable') return null;
  return (
    <div
      className={
        'pwa-install-control' + (managed || untrusted || pwa.justTrustedCert ? ' is-wide' : '')
      }
      data-testid="settings-pwa-status"
      data-status={pwa.status}
    >
      {embedded && (
        <div className="lan-ca-search" role="note">
          {pick(
            '请点右上角「⋯」选择在 Safari / 系统浏览器中打开，再下载证书或从浏览器菜单添加到主屏幕。',
            'Tap ⋯ at the top right and open in Safari or your system browser to download the CA or add to your Home Screen.',
          )}
        </div>
      )}
      {pwa.justTrustedCert && (
        <div className="lan-ca-trusted" role="status" data-testid="pwa-just-trusted">
          <Icon name="lock" size={15} />
          {pick(
            '证书已受信任，现在可以安装独立应用了。',
            'Certificate trusted. You can now install AI Pier.',
          )}
          <button type="button" className="lan-ca-mini-btn" onClick={dismissTrustedCert}>
            {pick('关闭', 'Dismiss')}
          </button>
        </div>
      )}
      {pwa.status === 'installed' && (
        <span className="pwa-status-pill is-installed">
          <Icon name="check" size={13} />
          {pick('已作为独立应用运行', 'Running as a standalone app')}
        </span>
      )}
      {pwa.status === 'prompt-ready' && (
        <button
          type="button"
          className="pwa-install-btn"
          data-testid="settings-install-pwa-btn"
          disabled={pwa.prompting}
          onClick={() => void pwa.install()}
        >
          <Icon name="download" size={14} />
          {pwa.prompting
            ? pick('正在打开安装窗口…', 'Opening install prompt…')
            : mobile
              ? pick('安装独立应用', 'Install app')
              : pick('安装桌面应用', 'Install desktop app')}
        </button>
      )}
      {untrusted && (
        <>
          <span className="pwa-status-pill is-warn">
            <Icon name="alert" size={13} />
            {pick('HTTPS 证书未受信任', 'HTTPS certificate untrusted')}
          </span>
          <p className="pwa-install-hint">
            {pick(
              '浏览器已拦截 PWA 安装与 Web Push。请先核实当前入口的证书来源，信任证书后重启浏览器。',
              'Your browser blocked PWA install and Web Push. Verify the certificate source, trust it and restart your browser.',
            )}
          </p>
        </>
      )}
      {pwa.status === 'insecure' && (
        <>
          <span className="pwa-status-pill is-warn">
            <Icon name="alert" size={13} />
            {pick('需要 HTTPS 或本机地址', 'HTTPS or localhost required')}
          </span>
          <p className="pwa-install-hint">
            {pick(
              '当前为非 HTTPS 远程地址，浏览器不开放 PWA 安装。请改用内置局域网 HTTPS（设备面板一键开启）、Tailscale HTTPS 或本机 127.0.0.1 访问。',
              'Remote HTTP origins cannot install PWAs. Use built-in LAN HTTPS (Devices), Tailscale HTTPS, or local 127.0.0.1.',
            )}
          </p>
        </>
      )}
      {pwa.status === 'manual' && !embedded && (
        <>
          <span className="pwa-status-pill">
            <Icon name="download" size={13} />
            {pick('可通过浏览器安装', 'Install via browser')}
          </span>
          <p className="pwa-install-hint">
            {pwa.lastOutcome === 'dismissed' && pick('已取消安装。', 'Install dismissed. ')}
            <ManualInstallHint pwa={pwa} />
          </p>
        </>
      )}
      {managed && !untrusted && (
        <p className="pwa-install-hint">
          {pick(
            '以下根证书仅适用于局域网入口 ',
            'This root certificate is only for the LAN workspace at ',
          )}
          <code>{lanExposure?.origin}</code>
        </p>
      )}
      {(untrusted || managed) && (
        <LanCaTrustGuide
          key={pwa.status}
          client={client}
          lanExposure={lanExposure}
          loading={Boolean(client) && devicesQuery.isPending}
          queryError={devicesQuery.isError}
          defaultPlatform={pwa.clientPlatform}
          defaultAndroidBrand={pwa.androidBrand}
          defaultExpanded={untrusted}
          mode="settings"
        />
      )}
      {managed && lanExposure.caDownloadAvailable && (
        <MobileCaQrCard
          key={lanExposure.origin + ':' + lanExposure.caFingerprint}
          client={client}
          subject={lanExposure.caSubject}
        />
      )}
    </div>
  );
}

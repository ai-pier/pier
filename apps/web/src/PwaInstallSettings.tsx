import { useQuery } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { useLocale } from './i18n.tsx';
import { LanCaTrustGuide } from './LanCaTrustGuide.tsx';
import type { PwaInstallController } from './pwa-install.ts';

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
    enabled: Boolean(client) && pwa.status === 'cert-untrusted',
    retry: false,
  });
  const lanExposure = devicesQuery.data?.lanExposure;

  if (pwa.status === 'unavailable') return null;

  if (pwa.status === 'installed') {
    return (
      <div
        className="pwa-install-control"
        data-testid="settings-pwa-status"
        data-status="installed"
      >
        <span className="pwa-status-pill is-installed">
          <Icon name="check" size={13} />
          {pick('已作为独立应用运行', 'Running as desktop app')}
        </span>
      </div>
    );
  }

  if (pwa.status === 'prompt-ready') {
    return (
      <div
        className="pwa-install-control"
        data-testid="settings-pwa-status"
        data-status="prompt-ready"
      >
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
            : pick('安装桌面应用', 'Install desktop app')}
        </button>
      </div>
    );
  }

  if (pwa.status === 'cert-untrusted') {
    return (
      <div
        className="pwa-install-control is-wide"
        data-testid="settings-pwa-status"
        data-status="cert-untrusted"
      >
        <span className="pwa-status-pill is-warn">
          <Icon name="alert" size={13} />
          {pick('HTTPS 证书未受信任', 'HTTPS certificate untrusted')}
        </span>
        <p className="pwa-install-hint">
          {pick(
            '浏览器因当前 HTTPS 证书未被系统信任，已拦截 PWA 安装与 Web Push。请下载并信任根证书后重启浏览器。',
            'Your browser blocked PWA install and Web Push because this HTTPS certificate is not yet trusted. Download and trust the Root CA, then restart your browser.',
          )}
        </p>
        <LanCaTrustGuide
          key="cert-untrusted"
          client={client}
          lanExposure={lanExposure}
          loading={Boolean(client) && devicesQuery.isPending}
          queryError={devicesQuery.isError}
          defaultPlatform={pwa.clientPlatform}
          defaultExpanded
          mode="settings"
        />
      </div>
    );
  }

  if (pwa.status === 'insecure') {
    return (
      <div className="pwa-install-control" data-testid="settings-pwa-status" data-status="insecure">
        <span className="pwa-status-pill is-warn">
          <Icon name="alert" size={13} />
          {pick('需要 HTTPS 或本机地址', 'HTTPS or localhost required')}
        </span>
        <p className="pwa-install-hint">
          {pick(
            '当前为非 HTTPS 远程地址，浏览器不开放 PWA 安装；请改用内置局域网 HTTPS（设备面板一键开启）、Tailscale HTTPS 或本机 127.0.0.1 访问。',
            'Remote HTTP origins cannot install PWAs. Use built-in LAN HTTPS (Devices), Tailscale HTTPS, or local 127.0.0.1.',
          )}
        </p>
      </div>
    );
  }

  const manualHint =
    pwa.browserHint === 'safari-macos'
      ? pick(
          '在 Safari 菜单栏选择「文件 → 添加到程序坞」即可作为独立应用使用。',
          'In Safari, choose File → Add to Dock to install as a standalone app.',
        )
      : pwa.browserHint === 'safari-ios'
        ? pick(
            '点击 Safari 底部「分享 → 添加到主屏幕」即可作为独立应用使用。',
            'Tap Share → Add to Home Screen in Safari to install.',
          )
        : pwa.lastOutcome === 'dismissed'
          ? pick(
              '已取消刚才的安装弹窗；你仍可随时点击地址栏右侧的安装图标或在浏览器菜单中选择「安装 AI Pier」。',
              'Install dialog dismissed. You can still install anytime from the address bar icon or browser menu.',
            )
          : pick(
              '点击浏览器地址栏右侧的安装图标，或在浏览器菜单中选择「安装 AI Pier」即可作为独立窗口运行。',
              'Click the install icon in the address bar or choose “Install AI Pier” from the browser menu.',
            );

  const showCaShortcut = Boolean(lanExposure?.active && lanExposure?.caAvailable && client);

  return (
    <div
      className={'pwa-install-control' + (showCaShortcut ? ' is-wide' : '')}
      data-testid="settings-pwa-status"
      data-status="manual"
    >
      <span className="pwa-status-pill">
        <Icon name="download" size={13} />
        {pick('可通过浏览器安装', 'Install via browser')}
      </span>
      <p className="pwa-install-hint">{manualHint}</p>
      {showCaShortcut && (
        <LanCaTrustGuide
          key="manual"
          client={client}
          lanExposure={lanExposure}
          defaultPlatform={pwa.clientPlatform}
          defaultExpanded={false}
          mode="settings"
        />
      )}
    </div>
  );
}

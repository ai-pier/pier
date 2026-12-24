import { useState } from 'react';
import type { LanExposureStatus } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import { copyPromptText as copyText } from './restart-banner-utils.ts';
import {
  ANDROID_BRAND_GUIDES,
  getAndroidBrandGuide,
  getLanCaTrustCommand,
  type AndroidBrand,
  resolveSettingsLanCaStatus,
  type LanCaGuideStatus,
  type PwaClientPlatform,
} from './pwa-install.ts';

const PLATFORMS: ReadonlyArray<{ id: PwaClientPlatform; label: string }> = [
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
  { id: 'ios', label: 'iOS / iPadOS' },
  { id: 'android', label: 'Android' },
  { id: 'linux', label: 'Linux' },
];

type CopyTarget = 'cmd' | 'fp' | 'search';

const DEFAULT_CA_FILENAME = 'ai-pier-root-ca.crt';

function triggerCertDownload(data: string | ArrayBuffer, filename: string) {
  const blob = new Blob([data], {
    type: typeof data === 'string' ? 'application/x-x509-ca-cert' : 'application/pkix-cert',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function LanCaTrustGuide({
  client,
  lanExposure,
  loading = false,
  queryError = false,
  currentOrigin,
  defaultPlatform = 'macos',
  defaultAndroidBrand = 'stock',
  defaultExpanded = false,
  mode = 'settings',
}: {
  client?: PierClient;
  lanExposure?: LanExposureStatus;
  loading?: boolean;
  queryError?: boolean;
  currentOrigin?: string;
  defaultPlatform?: PwaClientPlatform;
  defaultAndroidBrand?: AndroidBrand;
  defaultExpanded?: boolean;
  mode?: 'settings' | 'devices' | 'banner';
}) {
  const { locale, pick } = useLocale();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [platform, setPlatform] = useState<PwaClientPlatform>(defaultPlatform);
  const [brand, setBrand] = useState(defaultAndroidBrand);
  const android = getAndroidBrandGuide(brand);
  const search =
    brand === 'huawei'
      ? pick('从存储设备安装', 'Install from storage')
      : pick('CA 证书', 'CA certificate');
  const [downloading, setDownloading] = useState(false);
  const [downloadedFile, setDownloadedFile] = useState('');
  const [autoCopiedPlatform, setAutoCopiedPlatform] = useState<PwaClientPlatform | null>(null);
  const [downloadedFingerprint, setDownloadedFingerprint] = useState<string | undefined>();
  const [downloadError, setDownloadError] = useState('');
  const [copiedTarget, setCopiedTarget] = useState<CopyTarget | null>(null);

  const resolvedOrigin =
    currentOrigin ?? (typeof window !== 'undefined' ? window.location.origin : undefined);
  // HTTP settings provision a separate LAN listener, just like Devices.
  const managingLan =
    mode === 'devices' || (mode === 'settings' && resolvedOrigin?.startsWith('http://'));
  const guideStatus: LanCaGuideStatus = managingLan
    ? lanExposure?.active && lanExposure.caAvailable === true
      ? 'managed'
      : 'external'
    : resolveSettingsLanCaStatus({
        loading,
        error: queryError,
        lanExposure,
        currentOrigin: resolvedOrigin,
      });
  const canDownloadManagedCa = guideStatus === 'managed';
  const fingerprint = canDownloadManagedCa
    ? (lanExposure?.caFingerprint ?? downloadedFingerprint)
    : undefined;
  const caSubject = canDownloadManagedCa ? lanExposure?.caSubject : undefined;
  const trustCmd = getLanCaTrustCommand(platform, downloadedFile || DEFAULT_CA_FILENAME);

  function markCopied(kind: CopyTarget) {
    setCopiedTarget(kind);
    window.setTimeout(() => {
      setCopiedTarget((prev) => (prev === kind ? null : prev));
    }, 2200);
  }

  async function handleDownload(format: 'crt' | 'cer' | 'mobileconfig' = 'crt') {
    if (!client || !canDownloadManagedCa || downloading) return;
    setDownloading(true);
    setDownloadError('');
    setDownloadedFile('');
    setAutoCopiedPlatform(null);
    try {
      if (platform === 'ios' || defaultPlatform === 'ios') {
        const ticket = await client.createLanCaBrowserTicket();
        const url =
          format === 'mobileconfig'
            ? ticket.mobileConfigUrl
            : format === 'cer'
              ? ticket.cerUrl
              : ticket.crtUrl;
        if (!url.startsWith('/api/devices/lan-exposure/ca-ticket/'))
          throw new Error(pick('无效的证书下载地址', 'Invalid CA download URL'));
        window.location.assign(url);
        setExpanded(true);
        return;
      }
      if (format === 'cer') {
        triggerCertDownload(await client.downloadLanCaCer(), 'ai-pier-root-ca.cer');
        setExpanded(true);
        return;
      }
      const ca = await client.downloadLanCaCertificate();
      triggerCertDownload(ca.pem, ca.filename);
      setDownloadedFile(ca.filename);
      if (ca.fingerprint) setDownloadedFingerprint(ca.fingerprint);
      const nextCmd = getLanCaTrustCommand(platform, ca.filename);
      if (nextCmd && (await copyText(nextCmd))) {
        setAutoCopiedPlatform(platform);
        markCopied('cmd');
      }
      setExpanded(true);
    } catch (error) {
      setDownloadError(problem(error, locale));
    } finally {
      setDownloading(false);
    }
  }

  async function handleCopy(kind: CopyTarget, value: string) {
    if (await copyText(value)) {
      markCopied(kind);
    }
  }

  if (!canDownloadManagedCa && mode === 'devices') return null;

  const platformLabel = PLATFORMS.find((item) => item.id === platform)?.label ?? platform;

  return (
    <div
      className={`lan-ca-guide is-${mode}`}
      data-testid={`${mode}-lan-ca-guide`}
      data-guide-status={guideStatus}
    >
      {mode === 'banner' &&
        (guideStatus === 'unknown' ||
          (canDownloadManagedCa && lanExposure?.caDownloadAvailable)) && (
          <p className="lan-ca-summary" data-testid="lan-ca-scan-hint">
            {pick(
              '若使用 Pier 内置局域网 HTTPS，请在可信电脑上查看「设备」。如有「手机扫码下载根证书」，可免登录扫码下载，安装前请核对完整指纹。',
              'For built-in LAN HTTPS, look for Download CA on phone in Devices on a trusted computer. If available, scan without signing in and verify the full fingerprint before installing.',
            )}
          </p>
        )}
      <div className="lan-ca-actions">
        {canDownloadManagedCa && client && platform === 'ios' && (
          <button
            type="button"
            className="lan-ca-download-btn"
            data-testid="download-lan-ca-mobileconfig-btn"
            disabled={downloading}
            onClick={() => void handleDownload('mobileconfig')}
          >
            <Icon name="download" size={14} />
            {pick('下载配置描述文件 (.mobileconfig)', 'Download profile (.mobileconfig)')}
          </button>
        )}
        {canDownloadManagedCa && client && (
          <button
            type="button"
            className={platform === 'ios' ? 'lan-ca-secondary-btn' : 'lan-ca-download-btn'}
            data-testid="download-lan-ca-btn"
            disabled={downloading}
            onClick={() => void handleDownload()}
          >
            <Icon name="download" size={14} />
            {downloading
              ? pick('正在下载证书…', 'Downloading…')
              : trustCmd
                ? pick('下载证书并复制信任命令', 'Download CA & copy trust command')
                : pick('下载本地根证书 (.crt)', 'Download Root CA (.crt)')}
          </button>
        )}
        {canDownloadManagedCa && client && platform === 'android' && (
          <button
            type="button"
            className="lan-ca-secondary-btn"
            data-testid="download-lan-ca-cer-btn"
            disabled={downloading}
            onClick={() => void handleDownload('cer')}
          >
            {pick('备用下载 (.cer)', 'Alternative (.cer)')}
          </button>
        )}
        {canDownloadManagedCa && trustCmd && (
          <button
            type="button"
            className="lan-ca-secondary-btn"
            data-testid="copy-lan-ca-action-btn"
            onClick={() => void handleCopy('cmd', trustCmd)}
          >
            <Icon name={copiedTarget === 'cmd' ? 'check' : 'copy'} size={13} />
            {copiedTarget === 'cmd'
              ? pick('已复制信任命令', 'Command copied')
              : pick('仅复制信任命令', 'Copy trust command')}
          </button>
        )}
        {mode !== 'banner' && (
          <button
            type="button"
            className="lan-ca-toggle-btn"
            data-testid="toggle-lan-ca-guide-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <Icon name="shield" size={13} />
            {expanded
              ? pick('收起信任步骤', 'Hide trust steps')
              : pick('查看证书信任与 PWA 安装引导', 'How to trust & enable PWA')}
          </button>
        )}
      </div>

      {canDownloadManagedCa && platform === 'android' && (
        <p className="lan-ca-summary">
          {pick(
            '若文件选择器把 .crt 灰置，请改下 .cer。Android 11+ 限制网页直接启动 CA 安装器，请在设置中手动安装。',
            'If .crt is greyed out, download .cer instead. Android 11+ requires manual CA installation in Settings.',
          )}
        </p>
      )}
      {downloadedFile && (
        <p className="lan-ca-feedback is-ok" role="status" data-testid="lan-ca-download-ok">
          {trustCmd
            ? autoCopiedPlatform === platform
              ? pick(
                  `已下载 ${downloadedFile} 并复制了 ${platformLabel} 信任命令。执行前请核对文件名和完整指纹。`,
                  `Downloaded ${downloadedFile} and copied the ${platformLabel} trust command. Verify the file name and fingerprint before running it.`,
                )
              : pick(
                  `已下载 ${downloadedFile}——无需双击证书文件，请复制下方 ${platformLabel} 一键信任命令在终端执行，完成后重启浏览器。`,
                  `Downloaded ${downloadedFile}—no need to double-click the file; copy the ${platformLabel} trust command below and run it in your terminal, then restart your browser.`,
                )
            : pick(
                `已下载 ${downloadedFile}，请按下方步骤加入系统受信任根证书并重启浏览器。`,
                `Downloaded ${downloadedFile}. Follow the steps below to trust it, then restart your browser.`,
              )}
        </p>
      )}
      {downloadError && (
        <p className="lan-ca-feedback is-err" role="alert">
          {downloadError}
        </p>
      )}

      {expanded && (
        <div className="lan-ca-body" data-testid="lan-ca-guide-body">
          {guideStatus === 'loading' ? (
            <p className="lan-ca-external-note" data-testid="lan-ca-loading-note">
              {pick(
                '正在检查当前 HTTPS 入口的证书来源…',
                'Checking certificate configuration for this HTTPS origin…',
              )}
            </p>
          ) : guideStatus === 'unknown' ? (
            <p className="lan-ca-external-note" data-testid="lan-ca-unknown-note">
              {pick(
                '无法自动确认当前 HTTPS 入口的根证书来源（可能为非管理员账号、非 Hub 节点或状态查询失败）。若使用 Pier 内置局域网 HTTPS，请联系管理员或在 Hub 本机执行 pier expose lan ca 核对并导出根证书；若使用外部反代（nginx / Caddy），请联系管理员核实证书。',
                'Unable to verify whether this origin uses Pier’s managed local Root CA (for example, non-admin account, non-Hub node, or status query failed). If using Pier built-in LAN HTTPS, ask an admin or run `pier expose lan ca` on the Hub host; if using an external reverse proxy, contact its administrator to verify the certificate.',
              )}
            </p>
          ) : guideStatus === 'external' ? (
            <p className="lan-ca-external-note" data-testid="lan-ca-external-note">
              {pick(
                '当前访问地址未使用 Pier 正在运行的内置托管根证书（例如外部自签 nginx / Caddy 反代，或配置了自定义外部证书）。请联系管理员核实当前入口的证书。',
                'This HTTPS origin is not served by Pier’s active managed local Root CA (for example, an external reverse proxy or custom certificate). Ask the administrator to verify the certificate for this origin.',
              )}
            </p>
          ) : (
            <>
              <p className="lan-ca-summary">
                {pick(
                  '安装前请将系统证书详情中的完整 SHA-256 证书指纹与可信电脑上显示的值核对。新证书名称末尾的 8 位公钥标识仅用于区分。若同名旧证书的指纹不同，请确认它已停用，再移除旧证书并安装新证书。',
                  'Before installing, compare the full SHA-256 fingerprint in the system certificate details with the value on a trusted computer. The eight-character public key ID on new names is for identification only. If an older CA has the same name but a different fingerprint, confirm it is retired before replacing it.',
                )}
              </p>
              {mode !== 'banner' && trustCmd && (
                <p className="lan-ca-summary">
                  {pick(
                    '每台访问设备只需信任一次本机 Root CA；后续证书自动续期或局域网 IP 变更均自动受信任，地址栏消除红色警告后即可一键安装独立 PWA 应用与开启浏览器推送。',
                    'Trust this host’s Root CA once per client device. Future renewals and LAN IP changes stay trusted automatically, unlocking standalone PWA install and browser push.',
                  )}
                </p>
              )}

              <div
                className="lan-ca-tabs"
                role="tablist"
                aria-label={pick('选择客户端操作系统', 'Select client OS')}
              >
                {PLATFORMS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={platform === item.id}
                    className={'lan-ca-tab' + (platform === item.id ? ' is-active' : '')}
                    data-testid={`lan-ca-tab-${item.id}`}
                    onClick={() => {
                      setPlatform(item.id);
                      setDownloadError('');
                      setCopiedTarget(null);
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {trustCmd && (
                <p className="lan-ca-summary">
                  {pick(
                    '若重复下载生成 ai-pier-root-ca (1).crt，请先核对完整指纹，再将新文件改为命令中的文件名，避免误装旧证书。',
                    'A repeat download may be named ai-pier-root-ca (1).crt. Verify the fingerprint and make sure the command points to the new file in Downloads.',
                  )}
                </p>
              )}
              {platform === 'macos' && trustCmd && (
                <ol className="lan-ca-steps" data-testid="lan-ca-steps-macos">
                  <li>
                    {pick(
                      '点击上方「下载证书并复制信任命令」（无需双击打开 .crt，避免钥匙串误选「本地项目」）。',
                      'Click “Download CA & copy trust command” above (no need to double-click the .crt file).',
                    )}
                  </li>
                  <li>
                    {pick(
                      '打开「终端」直接粘贴回车并输入系统密码（自动导入「系统」钥匙串并设为「始终信任」）：',
                      'Paste and run the command in Terminal (imports into System keychain and sets Always Trust):',
                    )}
                    <div className="lan-ca-cmd">
                      <code data-testid="lan-ca-cmd-code">{trustCmd}</code>
                      <button
                        type="button"
                        className="lan-ca-mini-btn"
                        data-testid="copy-lan-ca-cmd-btn"
                        onClick={() => void handleCopy('cmd', trustCmd)}
                      >
                        <Icon name={copiedTarget === 'cmd' ? 'check' : 'copy'} size={12} />
                        {copiedTarget === 'cmd' ? pick('已复制', 'Copied') : pick('复制', 'Copy')}
                      </button>
                    </div>
                  </li>
                  <li>
                    {pick(
                      '按 ⌘Q 彻底退出并重开 Chrome / Edge / Safari 后刷新本页，即可一键安装独立桌面应用。',
                      'Press ⌘Q to fully quit and reopen Chrome / Edge / Safari, reload this page, and install AI Pier.',
                    )}
                  </li>
                </ol>
              )}

              {platform === 'windows' && trustCmd && (
                <ol className="lan-ca-steps" data-testid="lan-ca-steps-windows">
                  <li>
                    {pick(
                      '点击上方「下载证书并复制信任命令」，保存 ai-pier-root-ca.crt 至「下载」目录。',
                      'Click “Download CA & copy trust command” above to save ai-pier-root-ca.crt to Downloads.',
                    )}
                  </li>
                  <li>
                    {pick(
                      '以管理员身份打开 PowerShell，粘贴回车一步导入「受信任的根证书颁发机构」（也可手动双击证书导入「本地计算机 → 受信任的根证书颁发机构」）：',
                      'Open PowerShell as Administrator and run the command below to import into Trusted Root Certification Authorities (or double-click the file to import into Local Machine → Trusted Root):',
                    )}
                    <div className="lan-ca-cmd">
                      <code data-testid="lan-ca-cmd-code">{trustCmd}</code>
                      <button
                        type="button"
                        className="lan-ca-mini-btn"
                        data-testid="copy-lan-ca-cmd-btn"
                        onClick={() => void handleCopy('cmd', trustCmd)}
                      >
                        <Icon name={copiedTarget === 'cmd' ? 'check' : 'copy'} size={12} />
                        {copiedTarget === 'cmd' ? pick('已复制', 'Copied') : pick('复制', 'Copy')}
                      </button>
                    </div>
                  </li>
                  <li>
                    {pick(
                      '彻底关闭并重开 Edge / Chrome 后刷新本页，即可一键安装独立桌面应用。',
                      'Fully close and reopen Edge / Chrome, reload this page, and install the desktop app.',
                    )}
                  </li>
                </ol>
              )}

              {platform === 'ios' && (
                <ol className="lan-ca-steps" data-testid="lan-ca-steps-ios">
                  <li>
                    {pick(
                      '在 Safari 中下载配置描述文件，弹出「允许下载配置描述文件」时点「允许」。',
                      'Download the profile in Safari and tap Allow.',
                    )}
                  </li>
                  <li>
                    {pick(
                      '打开「设置」，点顶部「已下载描述文件」（或「通用 → VPN 与设备管理」），点「更多详情」。确认仅包含这 1 个 AI Pier 根证书，且指纹与可信电脑一致，再点「安装」。无法核对或不一致时请勿安装，改用可信渠道传送电脑下载的证书。',
                      'Open Settings → Profile Downloaded (or General → VPN & Device Management), then tap More Details. Tap Install only if the profile contains just this one AI Pier root certificate and its fingerprint matches the trusted computer. Otherwise, stop and transfer the certificate over a trusted channel.',
                    )}
                  </li>
                  <li>
                    <strong>{pick('最容易漏', 'Easy to miss')}</strong> ·{' '}
                    {pick(
                      '在「设置 → 通用 → 关于本机 → 证书信任设置」打开对应根证书的完全信任开关。',
                      'Enable full trust under Settings → General → About → Certificate Trust Settings.',
                    )}
                  </li>
                  <li>
                    {pick(
                      '回到 Safari 打开工作区，点底部「分享 ↑ → 添加到主屏幕」。',
                      'Open the workspace in Safari and tap Share → Add to Home Screen.',
                    )}
                  </li>
                </ol>
              )}

              {platform === 'android' && (
                <>
                  <div
                    className="lan-ca-tabs"
                    aria-label={pick('手机品牌', 'Phone brand')}
                    role="group"
                  >
                    {ANDROID_BRAND_GUIDES.map((item) => (
                      <button
                        type="button"
                        key={item.id}
                        className={'lan-ca-tab' + (item.id === brand ? ' is-active' : '')}
                        aria-pressed={item.id === brand}
                        data-testid={`lan-ca-brand-${item.id}`}
                        onClick={() => {
                          setBrand(item.id);
                          setCopiedTarget(null);
                        }}
                      >
                        {pick(item.label, item.system)}
                      </button>
                    ))}
                  </div>
                  <div className="lan-ca-search">
                    <span>
                      {pick('1 秒直达 · 在系统「设置」顶栏搜', 'Search in Settings for')}{' '}
                      <strong>{search}</strong>
                    </span>
                    <button
                      type="button"
                      className="lan-ca-mini-btn"
                      data-testid="copy-lan-ca-search-btn"
                      onClick={() => void handleCopy('search', search)}
                    >
                      {copiedTarget === 'search'
                        ? pick('已复制', 'Copied')
                        : pick('复制搜索词', 'Copy search term')}
                    </button>
                  </div>
                  <ol className="lan-ca-steps" data-testid="lan-ca-steps-android">
                    <li>
                      {pick(
                        '前置要求：手机需已设锁屏密码。下载证书后，在设置中搜索或按以下路径打开。',
                        'Set a screen lock password first. Download the CA and search in Settings or follow this path.',
                      )}
                      <div data-testid="lan-ca-android-path">
                        <strong>{android.system}</strong> · {pick(android.path, android.pathEn)}
                      </div>
                    </li>
                    <li>
                      {pick(
                        '在「下载」中选中证书。「网络可能会受到监控」是系统正常提示，核对指纹无误后点「仍然安装」。',
                        'Pick the certificate in Downloads. Android may warn that the network could be monitored. After verifying the fingerprint, tap Install anyway.',
                      )}
                    </li>
                    <li>
                      <strong>
                        {pick(
                          '从后台彻底划掉并重开浏览器，再访问工作区。仅刷新页面可能无效。',
                          'Swipe the browser away from recent apps and reopen it before visiting the workspace. A reload may not be enough.',
                        )}
                      </strong>
                    </li>
                    <li>
                      {pick(
                        'Chrome 右上角「⋮ → 安装应用 / 添加到主屏幕」，Edge 底部「≡ → 添加到手机」，国产浏览器底部菜单选「添加到主屏幕」，也可在工作区点「更多 → 安装独立应用」。',
                        'Chrome → ⋮ → Install app / Add to Home screen. Edge → ≡ → Add to phone. In other browsers check the bottom menu, or use More → Install app in AI Pier.',
                      )}
                    </li>
                  </ol>
                </>
              )}

              {platform === 'linux' && trustCmd && (
                <ol className="lan-ca-steps" data-testid="lan-ca-steps-linux">
                  <li>
                    {pick(
                      '点击上方「下载证书并复制信任命令」，保存 ai-pier-root-ca.crt 至 ~/Downloads。',
                      'Click “Download CA & copy trust command” above to save ai-pier-root-ca.crt to ~/Downloads.',
                    )}
                  </li>
                  <li>
                    {pick(
                      '在终端粘贴回车写入系统受信任根证书（如仅用于 Chrome / Edge，也可打开 chrome://certificate-manager 的「授权机构」直接导入并勾选信任网站）：',
                      'Run the command below in a terminal for system-wide trust (or import directly in Chrome / Edge under chrome://certificate-manager → Authorities):',
                    )}
                    <div className="lan-ca-cmd">
                      <code data-testid="lan-ca-cmd-code">{trustCmd}</code>
                      <button
                        type="button"
                        className="lan-ca-mini-btn"
                        data-testid="copy-lan-ca-cmd-btn"
                        onClick={() => void handleCopy('cmd', trustCmd)}
                      >
                        <Icon name={copiedTarget === 'cmd' ? 'check' : 'copy'} size={12} />
                        {copiedTarget === 'cmd' ? pick('已复制', 'Copied') : pick('复制', 'Copy')}
                      </button>
                    </div>
                  </li>
                  <li>
                    {pick(
                      '彻底重启浏览器后刷新本页，即可安装独立桌面应用。',
                      'Restart your browser and reload this page to install the desktop app.',
                    )}
                  </li>
                </ol>
              )}

              {(caSubject || fingerprint) && (
                <div className="lan-ca-meta">
                  {caSubject && (
                    <div className="lan-ca-meta-row">
                      <span>{pick('证书名称', 'CA Name')}</span>
                      <code>{caSubject}</code>
                    </div>
                  )}
                  {fingerprint && (
                    <>
                      <div className="lan-ca-meta-row">
                        <span>
                          {pick('证书 SHA-256', 'Certificate SHA-256')} ·{' '}
                          {fingerprint.replaceAll(':', '').slice(0, 8)}
                        </span>
                        <code className="lan-ca-fp" data-testid="lan-ca-fingerprint">
                          {fingerprint}
                        </code>
                        <button
                          type="button"
                          className="lan-ca-mini-btn"
                          onClick={() => void handleCopy('fp', fingerprint)}
                        >
                          <Icon name={copiedTarget === 'fp' ? 'check' : 'copy'} size={12} />
                          {copiedTarget === 'fp' ? pick('已复制', 'Copied') : pick('复制', 'Copy')}
                        </button>
                      </div>
                      <p className="lan-ca-verify-note">
                        {pick(
                          '导入系统信任前，建议在 Hub 本机执行 ',
                          'Before trusting, verify on the Hub host via ',
                        )}
                        <code>pier expose lan ca</code>
                        {pick(
                          ' 确认 SHA-256 指纹一致。',
                          ' that this SHA-256 fingerprint matches.',
                        )}
                      </p>
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

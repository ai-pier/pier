import { useState, type ReactNode } from 'react';
import type { LanExposureStatus } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { BrandMark } from './AgentLogo.tsx';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { copyPromptText as copyText } from './restart-banner-utils.ts';
import {
  ANDROID_BRAND_GUIDES,
  getAndroidBrandGuide,
  getLanCaDesktopFilename,
  getLanCaTrustCommand,
  type AndroidBrand,
  resolveLanCaStatus,
  type LanCaGuideStatus,
  type PwaClientPlatform,
} from './pwa-install.ts';

const DESKTOP_SYSTEMS = [
  { id: 'macos', label: 'macOS' },
  { id: 'windows', label: 'Windows' },
  { id: 'linux', label: 'Linux' },
] as const;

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
  mode = 'install',
  guideStatus = resolveLanCaStatus({ lanExposure, currentOrigin: location.origin }),
  defaultPlatform = 'macos',
  defaultAndroidBrand = 'stock',
  defaultExpanded = false,
}: {
  client?: PierClient;
  lanExposure?: LanExposureStatus;
  guideStatus?: LanCaGuideStatus;
  defaultPlatform?: PwaClientPlatform;
  defaultAndroidBrand?: AndroidBrand;
  defaultExpanded?: boolean;
  mode?: 'install' | 'banner';
}) {
  const { locale, pick } = useLocale();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [choosing, setChoosing] = useState(false);
  const [platform, setPlatform] = useState(defaultPlatform);
  const [brand, setBrand] = useState(defaultAndroidBrand);
  const [downloading, setDownloading] = useState(false);
  const [downloadedFile, setDownloadedFile] = useState<string>();
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const mobile = platform === 'ios' || platform === 'android';
  const ios = platform === 'ios';
  const android = getAndroidBrandGuide(brand);
  const search =
    brand === 'huawei'
      ? pick('从存储设备安装', 'Install from storage')
      : pick('CA 证书', 'CA certificate');
  const command = mobile
    ? null
    : getLanCaTrustCommand(
        platform,
        downloadedFile ?? getLanCaDesktopFilename(lanExposure?.caFingerprint),
        locale,
      );
  const system = DESKTOP_SYSTEMS.find((item) => item.id === platform);
  const options = mobile
    ? [{ id: 'ios', label: 'iPhone / iPad' } as const, ...ANDROID_BRAND_GUIDES]
    : DESKTOP_SYSTEMS;

  async function copy(value: string) {
    const success = await copyText(value);
    setCopied(success);
    if (success) window.setTimeout(() => setCopied(false), 2200);
    return success;
  }

  async function download(format: 'crt' | 'cer' | 'mobileconfig' = 'crt') {
    if (!client || guideStatus !== 'managed' || downloading) return;
    setDownloading(true);
    setError('');
    setDone(false);
    setDownloadedFile(undefined);
    try {
      if (ios || defaultPlatform === 'ios') {
        const ticket = await client.createLanCaBrowserTicket();
        const url =
          format === 'mobileconfig'
            ? ticket.mobileConfigUrl
            : format === 'cer'
              ? ticket.cerUrl
              : ticket.crtUrl;
        if (!url.startsWith('/api/devices/lan-exposure/ca-ticket/'))
          throw new Error(pick('无效的证书下载地址', 'Invalid certificate download URL'));
        window.location.assign(url);
      } else if (format === 'cer') {
        triggerCertDownload(await client.downloadLanCaCer(), 'ai-pier-root-ca.cer');
      } else {
        const ca = await client.downloadLanCaCertificate();
        const filename = mobile
          ? ca.filename
          : getLanCaDesktopFilename(ca.fingerprint || lanExposure?.caFingerprint, ca.filename);
        triggerCertDownload(ca.pem, filename);
        setDownloadedFile(filename);
        const nextCommand = getLanCaTrustCommand(platform, filename, locale);
        if (nextCommand) setDone(await copy(nextCommand));
      }
      setExpanded(true);
    } catch (err) {
      setError(problem(err, locale));
    } finally {
      setDownloading(false);
    }
  }

  if (guideStatus !== 'managed' || !client) {
    return (
      <div
        className="lan-ca-guide lan-ca-strip is-warm"
        data-testid={`${mode}-lan-ca-guide`}
        data-guide-status={guideStatus}
      >
        <span data-testid={`lan-ca-${guideStatus}-note`}>
          {guideStatus === 'loading'
            ? pick(
                '正在检查当前 HTTPS 入口的证书来源…',
                'Checking the certificate for this HTTPS address…',
              )
            : guideStatus === 'external'
              ? pick(
                  '当前地址未使用 AI Pier 托管的局域网证书。请联系管理员核实此地址的证书。',
                  'This address does not use the AI Pier managed LAN certificate. Ask your administrator to verify its certificate.',
                )
              : pick(
                  '无法确认当前地址的证书来源。请联系管理员核实后再安装。',
                  'The certificate source is unknown. Ask your administrator to verify it before installing.',
                )}
        </span>
      </div>
    );
  }

  const selector = (
    <button
      type="button"
      className={mobile ? 'lan-ca-pill' : 'lan-ca-quiet'}
      data-testid="lan-ca-picker"
      aria-expanded={choosing}
      onClick={() => setChoosing(!choosing)}
    >
      {ios
        ? 'iPhone'
        : mobile
          ? pick(android.label, android.system)
          : system?.label + pick(' · 切换系统', ' · Change OS')}{' '}
      ▾
    </button>
  );
  const downloadButton = (
    <button
      type="button"
      className={mobile ? 'lan-ca-primary' : 'pwa-install-btn'}
      data-testid={ios ? 'download-lan-ca-mobileconfig-btn' : 'download-lan-ca-btn'}
      disabled={downloading}
      onClick={() => void download(ios ? 'mobileconfig' : 'crt')}
    >
      {downloading ? (
        pick('正在下载…', 'Downloading…')
      ) : ios ? (
        pick('⬇ 下载并打开系统安装提示', '⬇ Download profile to install')
      ) : mobile ? (
        pick('⬇ 下载安全证书 (.crt)', '⬇ Download certificate (.crt)')
      ) : done ? (
        <span data-testid="lan-ca-download-ok" role="status">
          {pick('✓ 已下载并复制', '✓ Downloaded and copied')}
        </span>
      ) : (
        pick('⬇ 下载并复制命令', '⬇ Download and copy command')
      )}
    </button>
  );
  const copyButton = (
    <button
      type="button"
      className={mobile ? 'lan-ca-search-copy' : 'lan-ca-mini-btn'}
      data-testid={mobile ? 'copy-lan-ca-search-btn' : 'copy-lan-ca-cmd-btn'}
      onClick={async () => {
        const success = await copy(command ?? search);
        if (command && downloadedFile) setDone(success);
      }}
    >
      {copied
        ? pick('已复制', 'Copied')
        : mobile
          ? pick('复制搜索词', 'Copy search term')
          : pick('复制', 'Copy')}
    </button>
  );

  return (
    <div
      className={`lan-ca-guide is-${mode}`}
      data-testid={`${mode}-lan-ca-guide`}
      data-guide-status={guideStatus}
    >
      {mode === 'banner' && lanExposure?.caDownloadAvailable && (
        <div data-testid="lan-ca-scan-hint">
          {pick(
            '也可在可信电脑的「设备」中点「安装到电脑 / 手机」。',
            'You can also choose Install on computer / phone in Devices on a trusted computer.',
          )}
        </div>
      )}
      {!defaultExpanded && (
        <div className="lan-ca-actions">
          <button
            type="button"
            className="lan-ca-quiet"
            data-testid="toggle-lan-ca-guide-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded
              ? pick('收起证书步骤 ▴', 'Hide certificate steps ▴')
              : pick('查看局域网证书步骤 ▾', 'LAN certificate steps ▾')}
          </button>
        </div>
      )}
      {error && (
        <div className="lan-ca-error" role="alert">
          {error}
        </div>
      )}
      {expanded && (
        <div className="lan-ca-body" data-testid="lan-ca-guide-body">
          {mobile ? (
            <div className="pwa-install-head">
              <div className="pwa-brand">
                {mode === 'banner' && <BrandMark size={34} />}
                <div>
                  {mode === 'banner' && <h2>{pick('安装 AI Pier', 'Install AI Pier')}</h2>}
                  {pick('3 步完成授权并添加到主屏幕', 'Set up and add to Home Screen in 3 steps')}
                </div>
              </div>
              {selector}
            </div>
          ) : (
            <div className={'lan-ca-strip' + (defaultExpanded ? ' is-warm' : '')}>
              <span>
                {defaultExpanded
                  ? pick(
                      '还差 1 步：先信任本机安全证书，重开浏览器即可一键安装',
                      'One step left. Trust this computer’s certificate and reopen your browser to install.',
                    )
                  : pick('信任局域网安全证书', 'Trust the LAN certificate')}
              </span>
              {selector}
            </div>
          )}
          {choosing && (
            <div
              className="lan-ca-options"
              role="group"
              aria-label={
                mobile ? pick('选择机型', 'Phone model') : pick('选择系统', 'Operating system')
              }
            >
              {options.map((item) => {
                const isBrand = 'system' in item;
                const selected = isBrand ? !ios && item.id === brand : item.id === platform;
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={downloading}
                    data-testid={`lan-ca-${isBrand ? 'brand' : 'tab'}-${item.id}`}
                    aria-pressed={selected}
                    onClick={() => {
                      setChoosing(false);
                      if (selected) return;
                      if (isBrand) {
                        setBrand(item.id);
                        setPlatform('android');
                      } else setPlatform(item.id);
                      setDone(false);
                      setDownloadedFile(undefined);
                      setError('');
                      setCopied(false);
                    }}
                  >
                    {isBrand ? pick(item.label, item.system) : item.label}
                  </button>
                );
              })}
            </div>
          )}
          {system && command ? (
            <DesktopSteps
              platform={system.id}
              done={done}
              needsCopy={!!downloadedFile && !done && !downloading}
              command={command}
              downloadButton={downloadButton}
              copyButton={copyButton}
            />
          ) : (
            <div className="lan-ca-mobile" data-testid={`lan-ca-steps-${platform}`}>
              <section>
                <strong>
                  <span>1</span>
                  {ios
                    ? pick('下载本机安全描述文件', 'Download the security profile')
                    : pick('下载安全证书到手机', 'Download the security certificate')}
                </strong>
                {downloadButton}
                <div className="lan-ca-note">
                  {ios
                    ? pick('在 Safari 弹窗中点「允许」 · ', 'Tap Allow in Safari · ')
                    : pick('文件选择器里如变灰不可点？', 'File greyed out? ')}
                  <button
                    type="button"
                    disabled={downloading}
                    data-testid={ios ? 'download-lan-ca-btn' : 'download-lan-ca-cer-btn'}
                    onClick={() => void download(ios ? 'crt' : 'cer')}
                  >
                    {ios
                      ? pick('备用证书 (.crt)', 'Alternative (.crt)')
                      : pick('改下 .cer 备用版', 'Try .cer instead')}
                  </button>
                </div>
              </section>
              {ios ? (
                <section>
                  <strong>
                    <span>2</span>
                    {pick('在系统「设置」点 2 下完成授权', 'Complete both steps in Settings')}
                  </strong>
                  <div className="lan-ca-ios">
                    <span>⚙️</span>
                    <div>
                      <b>{pick('安装描述文件', 'Install the profile')}</b>
                      {pick(
                        '打开「设置」→ 点最顶部「已下载描述文件」→ 点右上角安装（若顶部未出现，进「通用 → VPN 与设备管理」）',
                        'Settings → Profile Downloaded → Install. If missing, open General → VPN & Device Management.',
                      )}
                    </div>
                  </div>
                  <div className="lan-ca-ios is-warm">
                    <span>🛡️</span>
                    <div>
                      <b>
                        {pick('开启完全信任', 'Enable full trust')}{' '}
                        <small>{pick('必做 · 容易漏', 'Required · Easy to miss')}</small>
                      </b>
                      <strong>
                        {pick(
                          '设置 → 通用 → 关于本机 → 证书信任设置',
                          'Settings → General → About → Certificate Trust Settings',
                        )}
                      </strong>
                      {pick(' → 打开 AI Pier 开关', ' → Enable AI Pier')}
                    </div>
                  </div>
                </section>
              ) : (
                <section>
                  <strong>
                    <span>2</span>
                    {pick('打开手机「设置」搜索导入', 'Search in Settings to import')}
                  </strong>
                  <div className="lan-ca-search">
                    <b>🔍 {search}</b>
                    {copyButton}
                  </div>
                  <div className="lan-ca-path" data-testid="lan-ca-android-path">
                    <b>
                      {android.system}
                      {pick(' 手动路径：', ' · ')}
                    </b>
                    {pick(android.path, android.pathEn)}
                  </div>
                  <div className="lan-ca-note">
                    {pick(
                      '需已设锁屏密码，导入时若提示「网络可能会受到监控」，点「仍然安装」即可。',
                      'Set a screen lock first. If Android warns that the network may be monitored, tap Install anyway.',
                    )}
                  </div>
                </section>
              )}
              <section>
                <strong>
                  <span>3</span>
                  {ios
                    ? pick('打开并添加到主屏幕', 'Open and add to Home Screen')
                    : pick('彻底划掉重开浏览器，再打开', 'Swipe away and reopen your browser')}
                </strong>
                <a className="lan-ca-primary" href={location.origin + location.pathname}>
                  {ios
                    ? pick('已完成，打开 AI Pier 工作区 →', 'Done, open AI Pier →')
                    : pick('重开后打开 AI Pier 工作区 →', 'After restarting, open AI Pier →')}
                </a>
                <div className="lan-ca-note">
                  {ios
                    ? pick(
                        '打开后点 Safari 底部「分享 ↑ → 添加到主屏幕」',
                        'In Safari, tap Share ↑ → Add to Home Screen',
                      )
                    : pick(
                        '进入后点浏览器菜单「安装应用 / 添加到主屏幕」',
                        'In the browser menu, tap Install app / Add to Home screen',
                      )}
                </div>
              </section>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function DesktopSteps({
  platform,
  done,
  needsCopy,
  command,
  downloadButton,
  copyButton,
}: {
  platform: (typeof DESKTOP_SYSTEMS)[number]['id'];
  done: boolean;
  needsCopy: boolean;
  command: string;
  downloadButton: ReactNode;
  copyButton: ReactNode;
}) {
  const { pick } = useLocale();
  return (
    <>
      <div className="lan-ca-steps" data-testid={`lan-ca-steps-${platform}`}>
        <div className={`lan-ca-step ${done ? 'is-done' : 'is-primary'}`}>
          <span className="lan-ca-number">{done ? '✓' : '1'}</span>
          <div>
            <div className="lan-ca-actions">
              <strong>
                {pick('下载证书并复制安装命令', 'Download the certificate and copy the command')}
              </strong>
              {downloadButton}
            </div>
            <div className="lan-ca-description">
              {needsCopy
                ? pick(
                    '证书已下载，请点第 2 步的「复制」或手动复制命令。',
                    'Certificate downloaded. Copy the command in step 2.',
                  )
                : pick(
                    '无需双击证书文件，点按钮会自动保存证书并复制好命令。',
                    'The button saves the file and copies the command. No need to open the file.',
                  )}
            </div>
          </div>
        </div>
        <div className={'lan-ca-step' + (done ? ' is-primary' : '')}>
          <span className="lan-ca-number">2</span>
          <div>
            <strong>
              {platform === 'macos'
                ? pick(
                    '打开「终端」粘贴回车并输入电脑密码',
                    'Paste in Terminal, press Return and enter your password',
                  )
                : platform === 'windows'
                  ? pick(
                      '右键开始菜单打开「终端（管理员）」，粘贴回车',
                      'Right-click Start, open Terminal (Admin), paste and press Enter',
                    )
                  : pick(
                      '打开终端粘贴回车写入系统受信任根证书',
                      'Paste in Terminal and press Enter to trust the certificate',
                    )}
            </strong>
            <div className="lan-ca-cmd">
              <code tabIndex={0} title={command} data-testid="lan-ca-cmd-code">
                {command}
              </code>
              {copyButton}
            </div>
          </div>
        </div>
        <div className="lan-ca-step">
          <span className="lan-ca-number">3</span>
          <div>
            <strong>
              {platform === 'macos'
                ? pick(
                    '按 ⌘Q 彻底重开浏览器，回来点「安装」即可',
                    'Quit with ⌘Q, reopen the browser and click Install',
                  )
                : platform === 'windows'
                  ? pick(
                      '彻底关闭并重开 Edge / Chrome，回来点「安装」即可',
                      'Quit and reopen Edge or Chrome, then click Install',
                    )
                  : pick(
                      '彻底重启浏览器并刷新本页，即可安装独立应用',
                      'Restart your browser and reload this page to install',
                    )}
            </strong>
            <div className="lan-ca-description">
              {pick(
                '只需配置这一次，后续证书自动续期、局域网 IP 变化都会保持受信任。',
                'Set up once. Trust persists through renewals and LAN IP changes.',
              )}
            </div>
          </div>
        </div>
      </div>
      <details className="lan-ca-details">
        <summary>{pick('常见问题 ▾', 'Common questions ▾')}</summary>
        <div>
          {pick(
            '如果浏览器修改了默认下载目录，将命令中的下载路径替换为实际保存位置即可。',
            'If your browser uses a different download folder, replace the path in the command with the actual file location.',
          )}
        </div>
        <div>
          {pick(
            '安装后请彻底退出并重开浏览器，只关标签页不够。',
            'Quit the entire browser and reopen it. Closing the tab alone is insufficient.',
          )}
        </div>
      </details>
    </>
  );
}

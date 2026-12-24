import { createHash, X509Certificate } from 'node:crypto';
import { ANDROID_BRAND_GUIDES, IN_APP_BROWSER } from '../../mobile-ca-guides.ts';
import { LAN_CA_DOWNLOAD_FILENAME, type LanCaInfo } from './lan-tls-cert.ts';

export const LAN_CA_MOBILECONFIG_FILENAME = 'ai-pier-root-ca.mobileconfig';
export const LAN_CA_CER_FILENAME = 'ai-pier-root-ca.cer';

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

// UUIDv8 with separate namespaces for the profile and its certificate payload.
function payloadUuid(fingerprint: string, kind: string) {
  const bytes = createHash('sha256').update(kind).update(fingerprint).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return [
    bytes.subarray(0, 4),
    bytes.subarray(4, 6),
    bytes.subarray(6, 8),
    bytes.subarray(8, 10),
    bytes.subarray(10, 16),
  ]
    .map((part) => part.toString('hex'))
    .join('-');
}

export function buildLanCaMobileConfig(ca: LanCaInfo): string {
  const cert = new X509Certificate(ca.certPem);
  const data = cert.raw
    .toString('base64')
    .match(/.{1,76}/g)!
    .join('\n');
  const name = escapeXml(ca.subject);
  const profile = payloadUuid(cert.fingerprint256, 'profile');
  const root = payloadUuid(cert.fingerprint256, 'root');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadType</key><string>Configuration</string>
  <key>PayloadVersion</key><integer>1</integer>
  <key>PayloadIdentifier</key><string>com.ai-pier.lan.${escapeXml(profile)}</string>
  <key>PayloadUUID</key><string>${escapeXml(profile)}</string>
  <key>PayloadDisplayName</key><string>${name}</string>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadType</key><string>com.apple.security.root</string>
      <key>PayloadVersion</key><integer>1</integer>
      <key>PayloadIdentifier</key><string>com.ai-pier.lan.root.${escapeXml(root)}</string>
      <key>PayloadUUID</key><string>${escapeXml(root)}</string>
      <key>PayloadDisplayName</key><string>${name}</string>
      <key>PayloadCertificateFileName</key><string>${escapeXml(LAN_CA_CER_FILENAME)}</string>
      <key>PayloadContent</key><data>
${escapeXml(data)}
</data>
    </dict>
  </array>
</dict>
</plist>`;
}

export function renderLanCaMobileGuideHtml(
  ca: LanCaInfo,
  { path, workspaceOrigin }: { path: string; workspaceOrigin?: string },
): string {
  const origin =
    workspaceOrigin?.startsWith('https://') && URL.canParse(workspaceOrigin)
      ? new URL(workspaceOrigin)
      : null;
  const workspace =
    origin?.protocol === 'https:' &&
    !origin.username &&
    !origin.password &&
    origin.pathname === '/' &&
    !origin.search &&
    !origin.hash
      ? origin.origin
      : null;
  const base = escapeXml(path);
  const shortId =
    ca.subject.match(/\b[0-9A-F]{8}$/i)?.[0] ?? ca.fingerprint.replaceAll(':', '').slice(0, 8);
  const brands = ANDROID_BRAND_GUIDES.map(
    (guide) =>
      `<button data-id="${guide.id}" data-pattern="${escapeXml(guide.pattern.source)}" data-path="${escapeXml(guide.system + ' · ' + guide.path)}">${escapeXml(guide.label)}</button>`,
  ).join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>AI Pier · 手机安装指引</title>
<style>
:root{color-scheme:light dark;--bg:#f3f6fa;--card:#fff;--ink:#182238;--sub:#465773;--line:#dae1ec;--link:#1753bc;--info:#eaf3ff;--warn:#fff2d6;--alert:#854400}
@media(prefers-color-scheme:dark){:root{--bg:#10151e;--card:#1b2331;--ink:#eff4ff;--sub:#c0cce0;--line:#37445c;--link:#9ac5ff;--info:#1c3452;--warn:#392d1c;--alert:#ffd289}}
*{box-sizing:border-box}
body{margin:0 auto;max-width:520px;padding:18px 14px 32px;background:var(--bg);color:var(--ink);font:15px/1.6 system-ui,sans-serif;overflow-wrap:anywhere}
h1{font-size:22px;margin:0}p,ol{margin:10px 0}ol{padding-left:1.5em}li{margin:8px 0}li::marker{color:var(--link);font-weight:bold}
section,aside{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px;margin-top:14px}
nav{display:flex;gap:7px;flex-wrap:wrap;margin-top:12px}
button,a{font:inherit;color:var(--link);cursor:pointer}
button{background:var(--card);border:1px solid var(--line);border-radius:24px;font-size:14px;padding:8px 12px}
a{display:block;padding:8px 0}
.primary,button[aria-pressed=true]{background:#225dc8;color:white;border-color:transparent}
.primary{border-radius:12px;padding:12px;text-decoration:none;text-align:center;font-weight:600}
aside,strong{color:var(--alert)}aside{background:var(--warn);margin:0 0 12px}
.info{background:var(--info);border-radius:10px;padding:12px;margin:0 0 12px}
small,code{color:var(--sub);font-size:13px}code{display:block;word-break:break-all}
#workspace{margin-top:16px}textarea{max-width:100%;font-size:16px}
</style>
</head>
<body>
<aside id="embedded" hidden>请点右上角「⋯」选择在 Safari / 系统浏览器中打开。内置浏览器可能拦截下载。
<button id="copy-link">复制当前引导链接</button></aside>
<h1>AI Pier · 手机安装指引</h1>
<small>安装前请用可信电脑核对完整的 SHA-256 证书指纹。机型不符时可手动切换。</small>
<nav aria-label="手机系统和品牌"><button data-id="ios">iPhone / iPad</button>${brands}</nav>
<section id="ios">
<a class="primary" href="${base}/${LAN_CA_MOBILECONFIG_FILENAME}">下载配置描述文件 (.mobileconfig)</a>
<a href="${base}/${LAN_CA_DOWNLOAD_FILENAME}">下载本地根证书 (.crt)</a>
<ol>
<li>请在 Safari 中下载，弹出「允许下载配置描述文件」时点「允许」。</li>
<li>打开系统「设置」，点顶部「已下载描述文件」（或「通用 → VPN 与设备管理」），点「更多详情」。确认仅包含这 1 个 AI Pier 根证书，且完整 SHA-256 证书指纹与可信电脑一致，再点「安装」。</li>
<li><strong>最容易漏</strong> · 打开「设置 → 通用 → 关于本机 → 证书信任设置」，打开对应根证书的完全信任开关。</li>
<li>回到 Safari 打开工作区，点底部「分享 ↑ → 添加到主屏幕」。</li>
</ol>
</section>
<section id="android" hidden>
<div class="info"><b>通用 1 秒直达法</b><br>打开系统「设置」，顶栏直接搜「<b id="term"></b>」。
<button id="copy-term">复制搜索词</button></div>
<a class="primary" href="${base}/${LAN_CA_DOWNLOAD_FILENAME}">下载本地根证书 (.crt)</a>
<a href="${base}/${LAN_CA_CER_FILENAME}">备用下载 (.cer) · 文件选择器中 .crt 灰置时改下 .cer</a>
<small>Android 11+ 限制网页直接启动 CA 安装器，请在设置中手动导入。</small>
<ol>
<li>前置要求：手机需已设锁屏密码。下载上方证书，在设置中搜索，或按以下路径查找。<p id="path"></p></li>
<li>从「下载」选择证书。系统弹窗「网络可能会受到监控」属正常提示，核对指纹无误后点「仍然安装」。</li>
<li><strong>必须从后台彻底划掉并重开浏览器</strong>，再打开工作区。仅刷新页面可能无效。</li>
<li>Chrome 右上角「⋮ → 安装应用 / 添加到主屏幕」，Edge 底部「≡ → 添加到手机」，国产浏览器底部菜单选「添加到主屏幕」，也可在工作区点「更多 → 安装独立应用」。</li>
</ol>
</section>
<section><b>${escapeXml(ca.subject)}</b><br>短标识 · ${escapeXml(shortId)}
<p>本页通过临时 HTTP 提供。请将系统证书详情中的完整 SHA-256 证书指纹与可信电脑上显示的值核对。<strong>无法核对或不一致时请勿安装。</strong>请改用可信渠道传送电脑下载的证书。</p>
<code>${escapeXml(ca.fingerprint)}</code></section>
${workspace ? `<a id="workspace" class="primary" href="${escapeXml(workspace)}">装好证书并重开浏览器后，点此打开 AI Pier 工作区</a>` : ''}
<script>${LAN_CA_MOBILE_GUIDE_SCRIPT}</script>
</body></html>`;
}

export const LAN_CA_MOBILE_GUIDE_SCRIPT = `
const byId = id => document.getElementById(id);
const ua = navigator.userAgent;
const tabs = Array.from(document.querySelectorAll('nav button'));
byId('embedded').hidden = !${IN_APP_BROWSER}.test(ua);
const text = document.createElement('textarea');
text.readOnly = true;
function select(tab) {
  text.remove();
  const id = tab.dataset.id;
  for (const item of tabs) item.setAttribute('aria-pressed', String(tab === item));
  byId('ios').hidden = id !== 'ios';
  byId('android').hidden = id === 'ios';
  byId('path').textContent = tab.dataset.path || '';
  byId('term').textContent = id === 'huawei' ? '从存储设备安装' : 'CA 证书';
  byId('copy-term').textContent = '复制搜索词';
}
for (const tab of tabs) tab.onclick = () => select(tab);
const ios = /iPhone|iPad|iPod/i.test(ua) || (/Mac/i.test(navigator.platform) && navigator.maxTouchPoints > 1);
select(ios ? tabs[0] : tabs.find(tab => tab.dataset.pattern && new RegExp(tab.dataset.pattern,'i').test(ua)) || tabs[tabs.length-1]);
function copy(button, value) {
  text.value = value;
  button.after(text);
  text.select();
  text.setSelectionRange(0, value.length);
  if (document.execCommand?.('copy')) {
    text.remove();
    button.textContent = '已复制';
  } else {
    button.textContent = '请长按复制';
  }
}
byId('copy-link').onclick = e => copy(e.currentTarget, location.href);
byId('copy-term').onclick = e => copy(e.currentTarget, byId('term').textContent);
`;

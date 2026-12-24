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

export function renderLanCaMobileGuideHtml({
  path,
  workspaceOrigin,
}: {
  path: string;
  workspaceOrigin?: string;
}): string {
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
  const brands = ANDROID_BRAND_GUIDES.map(
    (guide) =>
      `<button data-id="${guide.id}" data-pattern="${escapeXml(guide.pattern.source)}" data-system="${escapeXml(guide.system)}" data-path="${escapeXml(guide.path)}">${escapeXml(guide.label)}</button>`,
  ).join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>安装 AI Pier</title>
<style>
:root{color-scheme:light dark;--bg:#eef1f5;--card:#fff;--subtle:#f5f7fa;--ink:#111827;--sub:#4b5563;--muted:#6b7280;--line:#e5e7eb;--border:#d1d5db;--accent:#18181b;--inverse:#fff;--logo:#111827;--blue:#2563eb;--link:#1d4ed8;--info:#eff6ff;--edge:#bfdbfe;--warn:#fffbeb;--amber:#fcd34d;--alert:#92400e}
@media(prefers-color-scheme:dark){
:root{--bg:#0b0e14;--card:#141821;--subtle:#1b212e;--ink:#f3f4f6;--sub:#cbd5e1;--muted:#94a3b8;--line:#262f40;--border:#374151;--accent:#f3f4f6;--inverse:#111827;--logo:#2563eb;--blue:#3b82f6;--link:#93c5fd;--info:#3b82f624;--edge:#60a5fa52;--warn:#f59e0b24;--amber:#fbbf2459;--alert:#fde68a}}
*{box-sizing:border-box}
[hidden]{display:none}
body,main,section{display:flex;flex-direction:column;gap:12px}
body{margin:0 auto;max-width:520px;padding:16px 16px 24px;background:var(--bg);color:var(--ink);font:12px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",system-ui,sans-serif;overflow-wrap:anywhere;-webkit-text-size-adjust:100%}
button,a{font:inherit;cursor:pointer;color:var(--link);text-decoration:none}
button{padding:4px 12px;border:1px solid var(--line);border-radius:99px;background:var(--card);color:var(--sub)}
header,aside,.search,h2,.row{display:flex;align-items:center;gap:10px}
header{padding:4px 2px}
.logo,.icon,h2 span{flex:none;display:grid;place-items:center}
.logo{width:34px;height:34px;border-radius:10px;background:var(--logo);color:white}
h1,h2,p{margin:0}
h1{font-size:17px;line-height:1.25}
header div,p{color:var(--muted)}
header h1{color:var(--ink)}
#device,#copy-link{flex:none;white-space:nowrap;font-weight:600;color:var(--ink);border-color:var(--border)}
#device{margin-left:auto;padding:6px 11px}
nav{display:flex;flex-wrap:wrap;gap:6px;padding:10px;border-radius:12px;border:1px solid var(--line);background:var(--card)}
button[aria-pressed=true],#workspace,#finish h2 span{background:var(--accent);color:var(--inverse);border-color:var(--accent)}
section{padding:16px;border-radius:16px;border:1px solid var(--line);background:var(--card)}
h2{gap:9px;font-size:14.5px;font-weight:650}
h2 span{width:22px;height:22px;border-radius:50%;font-size:12px;font-weight:700}
.primary,#workspace{display:flex;align-items:center;justify-content:center;min-height:46px;border-radius:12px;font-size:15px;font-weight:650;text-align:center}
.primary,h2 span,#copy-term{background:var(--blue);color:white}
p{text-align:center;margin-top:-4px}
.row{align-items:flex-start;gap:11px;padding:11px 12px;border-radius:12px;background:var(--subtle);color:var(--sub)}
.icon{width:28px;height:28px;border-radius:8px;background:var(--card);border:1px solid var(--line);font-size:14px}
.row b{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:13.5px;color:var(--ink);margin-bottom:2px}
.row small{font-size:10.5px;font-weight:700;padding:1px 6px;border-radius:99px;background:#d97706;color:white}
.must,aside{background:var(--warn);border:1px solid var(--amber)}
aside{color:var(--alert);padding:10px 12px;border-radius:12px;font-size:12.5px;font-weight:550}
#copy-link{padding:5px 8px;border-radius:7px;font-size:12px}
.search{justify-content:space-between;gap:8px;padding:8px 8px 8px 13px;background:var(--info);border:1px solid var(--edge);border-radius:12px;color:var(--link);font-size:15px}
#copy-term{flex:none;border:0;border-radius:8px;padding:7px 14px;font-size:12.5px;font-weight:600}
.path{background:var(--subtle);border-radius:10px;color:var(--sub);padding:9px 11px}
.path b{color:var(--ink)}
#android section:last-child p{text-align:left;font-size:11.5px}
#finish{padding:14px 16px;gap:8px}
#workspace{min-height:44px;border-radius:11px;font-size:14px}
#finish p{margin:0}
textarea{width:100%;font-size:16px}
@media(max-width:360px){body{padding:12px}header,.search{gap:6px}#device,#copy-term{padding:6px 8px}.search{padding-left:8px;font-size:14px}}
</style>
</head>
<body>
<aside id="embedded" hidden><span>请点右上角「⋯」，在系统浏览器中打开后再下载 ↗</span><button id="copy-link">复制链接</button></aside>
<header>
<span class="logo" aria-hidden="true"><svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M4.5 7.5 12 3.5l7.5 4v9L12 20.5l-7.5-4v-9Z"/><circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none"/><path d="M12 3.5v5.9M19.5 7.5l-5.2 3.1M4.5 16.5l5.2-3.1" stroke-width="1.6" stroke-linecap="round"/></svg></span>
<div><h1>安装 AI Pier</h1>3 步完成授权并添加到主屏幕</div>
<button id="device" aria-expanded="false" aria-controls="models">iPhone ▾</button>
</header>
<nav id="models" aria-label="手机系统和品牌" hidden><button data-id="ios">iPhone / iPad</button>${brands}</nav>
<main id="ios">
<section>
<h2><span>1</span>下载本机安全描述文件</h2>
<a class="primary" href="${base}/${LAN_CA_MOBILECONFIG_FILENAME}">⬇ 下载并打开系统安装提示</a>
<p>在 Safari 弹窗中点「允许」 · <a href="${base}/${LAN_CA_DOWNLOAD_FILENAME}">备用证书 (.crt)</a></p>
</section>
<section>
<h2><span>2</span>在系统「设置」点 2 下完成授权</h2>
<div class="row"><span class="icon">⚙️</span><div><b>安装描述文件</b>打开「设置」→ 点最顶部<strong>「已下载描述文件」</strong>→ 点右上角安装（若顶部未出现，进「通用 → VPN 与设备管理」）</div></div>
<div class="row must"><span class="icon">🛡️</span><div><b>开启完全信任 <small>必做 · 容易漏</small></b><strong>设置 → 通用 → 关于本机 → 证书信任设置</strong> → 打开 AI Pier 开关</div></div>
</section>
</main>
<main id="android" hidden>
<section>
<h2><span>1</span>下载安全证书到手机</h2>
<a class="primary" href="${base}/${LAN_CA_DOWNLOAD_FILENAME}">⬇ 下载安全证书 (.crt)</a>
<p>文件选择器里如变灰不可点？<a href="${base}/${LAN_CA_CER_FILENAME}">改下 .cer 备用版</a></p>
</section>
<section>
<h2><span>2</span>打开手机「设置」搜索导入</h2>
<div class="search"><strong>🔍 <span id="term"></span></strong><button id="copy-term">复制搜索词</button></div>
<div class="path"><b id="system"></b><span id="path"></span></div>
<p>需已设锁屏密码，导入时若提示「网络可能会受到监控」，点「仍然安装」即可。</p>
</section>
</main>
<section id="finish">
<h2><span>3</span><b id="finish-title"></b></h2>
${workspace ? `<a id="workspace" href="${escapeXml(workspace + '/?install=1')}"></a>` : ''}
<p id="finish-note"></p>
</section>
<script>${LAN_CA_MOBILE_GUIDE_SCRIPT}</script>
</body></html>`;
}

export const LAN_CA_MOBILE_GUIDE_SCRIPT = `
const byId = id => document.getElementById(id);
const ua = navigator.userAgent;
const tabs = Array.from(document.querySelectorAll('nav button'));
const device = byId('device');
byId('embedded').hidden = !${IN_APP_BROWSER}.test(ua);
const text = document.createElement('textarea');
text.readOnly = true;
function showModels(show) {
  byId('models').hidden = !show;
  device.setAttribute('aria-expanded', String(show));
}
device.onclick = () => showModels(byId('models').hidden);
function select(tab) {
  text.remove();
  byId('copy-link').textContent = '复制链接';
  const id = tab.dataset.id;
  const apple = id === 'ios';
  device.textContent = (apple ? 'iPhone' : tab.textContent) + ' ▾';
  showModels(false);
  for (const item of tabs) item.setAttribute('aria-pressed', String(tab === item));
  byId('ios').hidden = !apple;
  byId('android').hidden = apple;
  byId('system').textContent = apple ? '' : tab.dataset.system + ' 手动路径：';
  byId('path').textContent = tab.dataset.path || '';
  byId('term').textContent = id === 'huawei' ? '从存储设备安装' : 'CA 证书';
  byId('copy-term').textContent = '复制搜索词';
  byId('finish-title').textContent = apple ? '打开并添加到主屏幕' : '彻底划掉重开浏览器，再打开';
  const workspace = byId('workspace');
  if (workspace) workspace.textContent = apple ? '已完成，打开 AI Pier 工作区 →' : '重开后打开 AI Pier 工作区 →';
  byId('finish-note').textContent = apple ? '打开后点 Safari 底部「分享 ↑ → 添加到主屏幕」' : '进入后点浏览器菜单「安装应用 / 添加到主屏幕」';
}
for (const tab of tabs) tab.onclick = () => select(tab);
const ios = /iPhone|iPad|iPod/i.test(ua) || (/Mac/i.test(navigator.platform) && navigator.maxTouchPoints > 1);
select(ios ? tabs[0] : tabs.find(tab => tab.dataset.pattern && new RegExp(tab.dataset.pattern,'i').test(ua)) || tabs[tabs.length-1]);
function copy(button, value) {
  text.value = value;
  button.parentElement.after(text);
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

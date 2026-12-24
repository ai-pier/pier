// Both the standalone HTTP page and the signed-in workbench show these system menus.
export const IN_APP_BROWSER =
  /MicroMessenger|WeCom|wxwork|Feishu|Lark|DingTalk|\bQQ\/|QQ_iOS|Weibo|BytedanceWebview|aweme|Douyin|musical_ly|; wv\)/i;

export const ANDROID_BRAND_GUIDES = [
  {
    id: 'xiaomi',
    label: '小米 / Redmi',
    system: 'HyperOS / MIUI',
    pattern: /xiaomi|redmi|poco|miui|hyperos|\bmi [\dA-Z]/i,
    path: '设置 → 更多设置 → 系统安全 → 加密与凭据 → 安装证书 → CA 证书',
    pathEn:
      'Settings → Additional settings → System security → Encryption & credentials → Install a certificate → CA certificate',
  },
  {
    id: 'huawei',
    label: '华为 / 荣耀',
    system: 'HarmonyOS / MagicOS',
    pattern: /huawei|honor|harmonyos|magicos|emui/i,
    path: '设置 → 安全 → 更多安全设置 → 加密和凭据 → 从存储设备安装 → CA 证书',
    pathEn:
      'Settings → Security → More security settings → Encryption & credentials → Install from storage → CA certificate',
  },
  {
    id: 'oppo',
    label: 'OPPO / 一加',
    system: 'ColorOS · 真我',
    pattern: /oppo|oneplus|realme|coloros|\b(?:CPH|RMX)\d+/i,
    path: '设置 → 密码与安全 → 系统安全 → 凭据存储 → 安装证书 → CA 证书',
    pathEn:
      'Settings → Password & security → System security → Credential storage → Install a certificate → CA certificate',
  },
  {
    id: 'vivo',
    label: 'vivo / iQOO',
    system: 'OriginOS',
    pattern: /vivo|iqoo|originos|funtouch/i,
    path: '设置 → 安全 → 更多安全设置 → 加密与凭据 → 安装证书 → CA 证书',
    pathEn:
      'Settings → Security → More security settings → Encryption & credentials → Install a certificate → CA certificate',
  },
  {
    id: 'samsung',
    label: '三星',
    system: 'One UI',
    pattern: /samsung|\bSM-[A-Z]\d/i,
    path: '设置 → 安全与隐私 → 更多安全设置 → 从设备存储空间安装 → CA 证书',
    pathEn:
      'Settings → Security and privacy → More security settings → Install from device storage → CA certificate',
  },
  {
    id: 'stock',
    label: '原生 Android',
    system: 'Android / Pixel',
    pattern: /./,
    path: '设置 → 安全与隐私 → 更多安全与隐私 → 加密与凭据 → 安装证书 → CA 证书',
    pathEn:
      'Settings → Security & privacy → More security & privacy → Encryption & credentials → Install a certificate → CA certificate',
  },
] as const;

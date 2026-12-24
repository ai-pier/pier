import { useEffect } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import { QRCodeSVG } from 'qrcode.react';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';

export function MobileCaQrCard({ client, subject }: { client: PierClient; subject?: string }) {
  const { locale, pick } = useLocale();
  const { data, error, isPending, mutate, reset } = useMutation({
    mutationFn: () => client.createLanCaDownload(),
    gcTime: 0,
    retry: false,
  });
  useEffect(() => {
    if (!data) return;
    const timer = window.setTimeout(reset, data.expiresIn * 1000);
    return () => window.clearTimeout(timer);
  }, [data, reset]);

  return (
    <>
      <button
        type="button"
        className="lan-ca-secondary-btn"
        data-testid="create-lan-ca-qr"
        disabled={isPending}
        onClick={() => mutate()}
      >
        {isPending
          ? pick('正在生成…', 'Generating…')
          : data
            ? pick('重新生成二维码', 'New QR code')
            : pick('手机扫码下载根证书', 'Download CA on phone')}
      </button>
      {error && (
        <p role="alert" className="lan-ca-feedback is-err">
          {problem(error, locale)}
        </p>
      )}
      {data && (
        <div className="lan-ca-qr" data-testid="lan-ca-qr">
          <QRCodeSVG
            value={data.url}
            size={184}
            marginSize={4}
            level="M"
            title={pick('手机扫码下载根证书', 'Scan to download the Root CA')}
          />
          <div className="lan-ca-meta">
            <strong>
              {pick(
                `同一局域网扫码，${data.expiresIn} 秒内可切换浏览器，最多下载 6 次`,
                `Scan on this LAN for up to 6 downloads within ${data.expiresIn} seconds`,
              )}
            </strong>
            <span>
              {pick(
                '临时链接使用 HTTP。安装前请将系统证书详情中的完整 SHA-256 证书指纹与下方值逐位核对。无法核对或不一致时请勿安装，改用可信渠道传送电脑下载的证书。',
                'This temporary link uses HTTP. Compare the full SHA-256 fingerprint in the system certificate details with the value below. If you cannot verify a match, stop and transfer the certificate from this computer over a trusted channel.',
              )}
            </span>
            {subject && <code>{subject}</code>}
            <span>{pick('证书指纹 SHA-256', 'Certificate SHA-256')}</span>
            <code className="lan-ca-qr-fingerprint" data-testid="lan-ca-qr-fingerprint">
              {data.fingerprint}
            </code>
            <span>
              {pick(
                'Android 在系统设置中安装 CA 证书后彻底退出并重开浏览器。iOS 用 Safari 下载描述文件，点「更多详情」，确认仅包含这 1 个 AI Pier 根证书且指纹与上方一致，再点「安装」。然后在「关于本机 → 证书信任设置」启用完全信任。',
                'On Android, install the CA in Settings and fully restart the browser. On iOS, download in Safari and tap More Details. Tap Install only if the profile contains just this one AI Pier root certificate and its fingerprint matches the value above. Then enable full trust in About → Certificate Trust Settings.',
              )}
            </span>
            <details>
              <summary>{pick('查看临时下载地址', 'Show temporary URL')}</summary>
              <code>{data.url}</code>
            </details>
          </div>
        </div>
      )}
    </>
  );
}

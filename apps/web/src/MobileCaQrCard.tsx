import { useEffect } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { PierClient } from '@ai-pier/sdk';
import { QRCodeSVG } from 'qrcode.react';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';

export function MobileCaQrCard({
  client,
  autoGenerate = false,
}: {
  client: PierClient;
  autoGenerate?: boolean;
}) {
  const { locale, pick } = useLocale();
  const { data, error, isPending, mutate, reset } = useMutation({
    mutationFn: () => client.createLanCaDownload(),
    gcTime: 0,
    retry: false,
  });
  useEffect(() => {
    if (autoGenerate) mutate();
  }, [autoGenerate, mutate]);
  useEffect(() => {
    if (!data) return;
    const timer = window.setTimeout(reset, data.expiresIn * 1000);
    return () => window.clearTimeout(timer);
  }, [data, reset]);

  if (!data)
    return (
      <>
        <button
          type="button"
          className="lan-ca-mini-btn"
          data-testid="create-lan-ca-qr"
          disabled={isPending}
          onClick={() => mutate()}
        >
          {isPending
            ? pick('正在生成…', 'Generating…')
            : autoGenerate
              ? pick('刷新二维码', 'Refresh QR code')
              : pick('手机扫码下载根证书', 'Download CA on phone')}
        </button>
        {error && (
          <div role="alert" className="lan-ca-error">
            {problem(error, locale)}
          </div>
        )}
      </>
    );

  return (
    <div className="lan-ca-qr" data-testid="lan-ca-qr">
      <div className="lan-ca-qr-split">
        <div className="lan-ca-qr-box">
          <QRCodeSVG
            value={data.url}
            size={164}
            marginSize={4}
            level="M"
            title={pick('用手机自带相机扫码', 'Scan with your phone camera')}
          />
          <div>
            {pick(`${data.expiresIn} 秒有效`, `Valid for ${data.expiresIn}s`)}
            <button
              type="button"
              className="lan-ca-mini-btn"
              data-testid="create-lan-ca-qr"
              onClick={() => mutate()}
            >
              {pick('刷新', 'Refresh')}
            </button>
          </div>
        </div>
        <div className="lan-ca-qr-steps">
          <div>
            <strong>{pick('用手机自带相机扫码', 'Scan with your phone camera')}</strong>
            <small>
              {pick(
                '保持手机与电脑在同一可信局域网。若用微信或飞书扫码，按提示切到系统浏览器。',
                'Use the same trusted network. From WeChat or Lark, switch to your system browser.',
              )}
            </small>
          </div>
          <div>
            <strong>{pick('按手机上的机型向导完成授权', 'Follow the steps for your phone')}</strong>
            <small>
              {pick(
                '页面会自动识别 iPhone / 小米 / 华为 / OPPO / vivo / 三星，约 30 秒完成。',
                'The guide detects your phone. Setup takes about 30 seconds.',
              )}
            </small>
          </div>
          <div>
            <strong>
              {pick('添加到主屏幕，随时像原生 App 一样使用', 'Add AI Pier to your Home Screen')}
            </strong>
            <small>
              {pick(
                '每台手机只需配置一次，后续自动保持可用。',
                'Set up each phone once and launch it like any other app.',
              )}
            </small>
          </div>
        </div>
      </div>
      <details className="lan-ca-details">
        <summary>{pick('查看链接', 'Show link')}</summary>
        <code>{data.url}</code>
      </details>
    </div>
  );
}

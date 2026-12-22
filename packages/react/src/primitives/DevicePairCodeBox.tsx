import { useState } from 'react';
import type { DevicePairCodeResult, LanExposureStatus, SuggestedOriginSource } from '@ai-pier/core';
import { copyToClipboard, isLoopbackOrigin, type PierLocale } from './shared.ts';

export interface DevicePairCodeBoxProps {
  origin: string;
  suggestedOrigin?: string;
  suggestedOriginSource?: SuggestedOriginSource;
  lanExposure?: LanExposureStatus;
  pairResult: DevicePairCodeResult | null;
  generating: boolean;
  enablingLan?: boolean;
  disablingLan?: boolean;
  locale: PierLocale;
  onOriginChange: (next: string) => void;
  onGenerate: () => void;
  onEnableLan?: () => void;
  onDisableLan?: () => void;
}

function suggestedOriginCaption(source: SuggestedOriginSource | undefined, isEn: boolean): string {
  if (source === 'lan-https') {
    return isEn
      ? 'LAN HTTPS endpoint active (certificate pin included automatically): '
      : '已启用局域网 HTTPS 入口（自动附带证书指纹）：';
  }
  if (source === 'tailscale') {
    return isEn
      ? 'Detected Tailscale private HTTPS origin: '
      : '已探测到 Tailscale 私有 HTTPS 入口：';
  }
  return isEn ? 'Detected workspace HTTPS origin: ' : '已识别当前工作区 HTTPS 入口：';
}

export function DevicePairCodeBox({
  origin,
  suggestedOrigin,
  suggestedOriginSource,
  lanExposure,
  pairResult,
  generating,
  enablingLan = false,
  disablingLan = false,
  locale,
  onOriginChange,
  onGenerate,
  onEnableLan,
  onDisableLan,
}: DevicePairCodeBoxProps) {
  const isEn = locale === 'en';
  const [copiedPair, setCopiedPair] = useState(false);
  const trimmedOrigin = origin.trim();
  const originIsLoopback = Boolean(trimmedOrigin) && isLoopbackOrigin(trimmedOrigin);
  const canGenerate = Boolean(trimmedOrigin) && !originIsLoopback;
  const pairCopyValue = pairResult ? (pairResult.command ?? pairResult.code) : '';

  return (
    <div className="pier-section pier-pair-box">
      <div className="pier-section-title">
        <span>{isEn ? 'Pair New Device' : '一键生成配对码'}</span>
      </div>
      <div className="pier-pair-row">
        <input
          type="text"
          className="pier-input"
          aria-label={isEn ? 'Hub origin URL' : '工作区接入地址'}
          placeholder="https://hub.example.com"
          value={origin}
          onChange={(e) => onOriginChange(e.target.value)}
        />
        <button
          type="button"
          className="pier-btn is-primary"
          disabled={generating || !canGenerate}
          data-testid="pier-devices-pair-btn"
          onClick={() => {
            if (!canGenerate) return;
            onGenerate();
          }}
        >
          {generating ? (isEn ? 'Generating…' : '生成中…') : isEn ? 'Generate Code' : '生成配对码'}
        </button>
      </div>
      {originIsLoopback && (
        <div
          className="pier-alert is-warning"
          role="alert"
          data-testid="pier-devices-loopback-warning"
        >
          {isEn
            ? 'Current origin is local loopback (127.0.0.1) and unreachable from other machines. Enable LAN HTTPS exposure or enter a reachable HTTPS origin.'
            : '当前地址为本机回环（127.0.0.1），直接复制到其他电脑无法连接；请开启局域网 HTTPS 入口或填写其他设备可访问的 HTTPS 地址。'}
        </div>
      )}
      {lanExposure && (onEnableLan || onDisableLan) && (
        <div className="pier-lan-exposure-bar" data-testid="pier-devices-lan-bar">
          {lanExposure.active && lanExposure.origin ? (
            <>
              <span className="pier-help-text">
                {isEn ? 'LAN HTTPS active: ' : '局域网 HTTPS 已开启：'}
                <code>{lanExposure.origin}</code>
              </span>
              {onDisableLan && (
                <button
                  type="button"
                  className="pier-btn is-subtle"
                  disabled={disablingLan}
                  data-testid="pier-devices-disable-lan-btn"
                  onClick={onDisableLan}
                >
                  {disablingLan
                    ? isEn
                      ? 'Disabling…'
                      : '关闭中…'
                    : isEn
                      ? 'Disable LAN HTTPS'
                      : '关闭局域网 HTTPS'}
                </button>
              )}
            </>
          ) : (
            <>
              {onEnableLan && (
                <button
                  type="button"
                  className="pier-btn is-primary"
                  disabled={enablingLan}
                  data-testid="pier-devices-enable-lan-btn"
                  onClick={onEnableLan}
                >
                  {enablingLan
                    ? isEn
                      ? 'Enabling LAN HTTPS…'
                      : '正在开启局域网 HTTPS…'
                    : isEn
                      ? 'Enable LAN HTTPS'
                      : '一键开启局域网 HTTPS 入口'}
                </button>
              )}
              {lanExposure.detectedLanIp && (
                <span className="pier-help-text">
                  {isEn ? 'Detected LAN IP: ' : '探测到局域网 IP：'}
                  <code>{lanExposure.detectedLanIp}</code>
                </span>
              )}
              {lanExposure.error && (
                <span className="pier-help-text" role="alert">
                  {lanExposure.error}
                </span>
              )}
            </>
          )}
        </div>
      )}
      {suggestedOrigin && (
        <p className="pier-help-text" data-testid="pier-devices-suggested-origin">
          {suggestedOriginCaption(suggestedOriginSource, isEn)}
          <code>{suggestedOrigin}</code>
        </p>
      )}
      {pairResult && (
        <div className="pier-pair-result" role="status" data-testid="pier-devices-pair-result">
          <div className="pier-pair-result-head">
            <strong>
              {isEn ? 'Pair Code: ' : '配对码：'}
              <code>{pairResult.code}</code>
            </strong>
            <span>
              {isEn
                ? `Valid for ${Math.max(1, Math.round(pairResult.expiresIn / 60))}m`
                : `${Math.max(1, Math.round(pairResult.expiresIn / 60))} 分钟内有效`}
            </span>
          </div>
          <div className="pier-code-copy-row">
            <code>{pairCopyValue}</code>
            <button
              type="button"
              className="pier-btn"
              data-testid="pier-devices-pair-copy"
              aria-label={isEn ? 'Copy connect command' : '复制接入命令'}
              onClick={() => {
                void copyToClipboard(pairCopyValue).then((ok) => {
                  if (ok) {
                    setCopiedPair(true);
                    setTimeout(() => setCopiedPair(false), 1800);
                  }
                });
              }}
            >
              {copiedPair ? (isEn ? 'Copied' : '已复制') : isEn ? 'Copy Command' : '复制命令'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

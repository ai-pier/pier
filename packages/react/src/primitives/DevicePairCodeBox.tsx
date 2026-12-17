import { useState } from 'react';
import type { DevicePairCodeResult } from '@ai-pier/core';
import { copyToClipboard, type PierLocale } from './shared.ts';

export interface DevicePairCodeBoxProps {
  origin: string;
  suggestedOrigin?: string;
  pairResult: DevicePairCodeResult | null;
  generating: boolean;
  locale: PierLocale;
  onOriginChange: (next: string) => void;
  onGenerate: () => void;
}

export function DevicePairCodeBox({
  origin,
  suggestedOrigin,
  pairResult,
  generating,
  locale,
  onOriginChange,
  onGenerate,
}: DevicePairCodeBoxProps) {
  const isEn = locale === 'en';
  const [copiedPair, setCopiedPair] = useState(false);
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
          disabled={generating}
          data-testid="pier-devices-pair-btn"
          onClick={onGenerate}
        >
          {generating ? (isEn ? 'Generating…' : '生成中…') : isEn ? 'Generate Code' : '生成配对码'}
        </button>
      </div>
      {suggestedOrigin && (
        <p className="pier-help-text">
          {isEn ? 'Detected private HTTPS origin: ' : '已探测本机私有 HTTPS 入口：'}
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

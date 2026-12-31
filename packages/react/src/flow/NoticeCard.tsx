import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  extractTurnFailureLinks,
  normalizeTurnFailureLinks,
  splitTextWithSafeUrls,
  type Presentation,
  type TurnFailureLink,
} from '@ai-pier/core';
import { Disclosure, Status } from './Steps.tsx';
import { resolveNoticeHeading } from './notice-heading.ts';
import { print } from './view-data.ts';
import { resolveWaitLocale } from './waiting-presentation.ts';

const CJK_RE = /[\u4e00-\u9fff]/;

function extractLinkHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export function resolveActionLinkLabel(link: TurnFailureLink, isEn: boolean): string {
  const rawLabel = link.label?.trim();
  if (rawLabel) {
    if (isEn || CJK_RE.test(rawLabel)) return rawLabel;
    if (
      /^(?:verify(?:\s+your)?\s+account|complete\s+verification|verify|validate(?:\s+account)?)$/i.test(
        rawLabel,
      )
    ) {
      return '前往验证';
    }
    if (/^(?:appeal|submit\s+(?:an\s+)?appeal|request\s+review)$/i.test(rawLabel)) {
      return '提交申诉';
    }
    if (/^(?:learn\s+more|more\s+info(?:rmation)?|read\s+more)$/i.test(rawLabel)) {
      return '了解更多';
    }
    if (/^(?:help|help\s+center|support|view\s+docs|documentation)$/i.test(rawLabel)) {
      return '查看帮助';
    }
    if (/^(?:upgrade|upgrade\s+plan|manage\s+billing|billing|add\s+credits)$/i.test(rawLabel)) {
      return '查看额度';
    }
    return rawLabel;
  }

  const target = link.url.toLowerCase();
  if (/verify|validation|signin|challenge|reauth|confirm/.test(target)) {
    return isEn ? 'Verify account' : '前往验证';
  }
  if (/appeal|dispute|review/.test(target)) {
    return isEn ? 'Submit appeal' : '提交申诉';
  }
  if (/support|help|docs/.test(target)) {
    return isEn ? 'Learn more' : '查看说明';
  }
  // Links are normalized before rendering. A query value or a partial word
  // on an unrelated page is not an account action.
  if (/(?:^|\/)(?:billing|upgrade|quota|plans?)(?:\/|$)/i.test(new URL(link.url).pathname)) {
    return isEn ? 'Manage quota' : '查看额度';
  }
  return isEn ? 'Open link' : '打开链接';
}

async function copyUrlText(url: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    let copied = false;
    try {
      await navigator.clipboard.writeText(url);
      copied = true;
    } catch {
      copied = false;
    }
    if (copied) return true;
  }
  if (typeof document === 'undefined' || !document.body) return false;
  const textarea = document.createElement('textarea');
  textarea.value = url;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return ok;
}

export interface FailureActionLinksProps {
  links: readonly TurnFailureLink[];
  isEn?: boolean;
  compact?: boolean;
}

export const FailureActionLinks = memo(function FailureActionLinks({
  links,
  isEn,
  compact = false,
}: FailureActionLinksProps) {
  const resolvedIsEn = isEn ?? resolveWaitLocale() === 'en';
  const safeLinks = useMemo(() => normalizeTurnFailureLinks(links), [links]);
  const [copyState, setCopyState] = useState<{ url: string; status: 'copied' | 'failed' } | null>(
    null,
  );
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = useCallback(async (url: string) => {
    const ok = await copyUrlText(url);
    setCopyState({ url, status: ok ? 'copied' : 'failed' });
    if (timerRef.current !== undefined) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      setCopyState((current) => (current?.url === url ? null : current));
    }, 1800);
  }, []);

  if (safeLinks.length === 0) return null;

  return (
    <div
      className={'flow-action-links' + (compact ? ' is-compact' : '')}
      data-pier-ui=""
      data-testid="failure-action-links"
    >
      {safeLinks.map((link, index) => {
        const label = resolveActionLinkLabel(link, resolvedIsEn);
        const host = extractLinkHost(link.url);
        const state = copyState?.url === link.url ? copyState.status : undefined;
        const copyText =
          state === 'copied'
            ? resolvedIsEn
              ? 'Copied'
              : '已复制'
            : state === 'failed'
              ? resolvedIsEn
                ? 'Failed'
                : '复制失败'
              : resolvedIsEn
                ? 'Copy'
                : '复制链接';
        return (
          <div
            key={link.url}
            className={'flow-action-link-item' + (index === 0 ? ' is-primary' : '')}
            data-testid="failure-action-link-item"
          >
            <a
              className="flow-action-link-anchor"
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              title={link.url}
              aria-label={`${label} (${host})`}
              data-testid="failure-action-link"
            >
              <span className="flow-action-link-label">{label}</span>
              <span className="flow-action-link-arrow" aria-hidden="true">
                ↗
              </span>
              <span className="flow-action-link-host" title={host}>
                {host}
              </span>
            </a>
            <button
              type="button"
              className={
                'flow-action-link-copy' +
                (state === 'copied' ? ' is-copied' : state === 'failed' ? ' is-failed' : '')
              }
              title={resolvedIsEn ? `Copy link: ${link.url}` : `复制链接：${link.url}`}
              aria-label={resolvedIsEn ? `Copy link (${host})` : `复制链接（${host}）`}
              data-testid="failure-action-copy"
              onClick={() => {
                void handleCopy(link.url);
              }}
            >
              {copyText}
            </button>
          </div>
        );
      })}
    </div>
  );
});

const LinkifiedText = memo(function LinkifiedText({ text }: { text: string }) {
  const segments = useMemo(() => splitTextWithSafeUrls(text), [text]);
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === 'link' ? (
          <a
            key={index}
            className="flow-detail-link"
            href={segment.href}
            target="_blank"
            rel="noopener noreferrer"
            title={segment.href}
          >
            {segment.text}
          </a>
        ) : (
          segment.text
        ),
      )}
    </>
  );
});

function NoticeDetailValue({ title, value }: { title: string; value: unknown }) {
  if (value === undefined) return null;
  const parts =
    Array.isArray(value) && value.length && value.every((v) => typeof v === 'string')
      ? value
      : [value];
  return (
    <section className="flow-value">
      <small>{title}</small>
      {parts.map((v, i) => (
        <pre key={i} className="flow-detail-pre">
          <LinkifiedText text={print(v)} />
        </pre>
      ))}
    </section>
  );
}

export interface NoticeProps {
  notice: Extract<Presentation, { kind: 'notice' }>;
  text: string;
  isEn?: boolean;
  defaultOpen?: boolean;
}

export const Notice = memo(function Notice({
  notice,
  text,
  isEn,
  defaultOpen = false,
}: NoticeProps) {
  const resolvedIsEn = isEn ?? resolveWaitLocale() === 'en';
  const heading = resolveNoticeHeading(notice);
  const links = useMemo(
    () =>
      extractTurnFailureLinks({
        links: notice.links,
        detail: notice.detail,
        text,
      }),
    [notice.links, notice.detail, text],
  );
  const [open, setOpen] = useState(defaultOpen);
  const detailTitle = resolvedIsEn ? 'Details' : '详情';

  const title = (
    <>
      <strong data-notice-decomposed={heading.decomposed ? 'codex-turn-outcome' : undefined}>
        {heading.label}
      </strong>
      {heading.status && <Status value={heading.status} />}
    </>
  );
  const body = text && text !== notice.title ? text : undefined;
  const hasDetails = Boolean(body || notice.detail !== undefined);

  if (links.length === 0) {
    if (!hasDetails) return <div className="flow-notice">{title}</div>;
    return (
      <Disclosure className="flow-notice" label={title} defaultOpen={defaultOpen}>
        {body && (
          <p className="flow-lines">
            <LinkifiedText text={body} />
          </p>
        )}
        <NoticeDetailValue title={detailTitle} value={notice.detail} />
      </Disclosure>
    );
  }

  return (
    <div
      className={'flow-notice flow-notice-card' + (notice.status === 'failed' ? ' is-failed' : '')}
      data-testid="notice-card"
      data-status={notice.status}
    >
      {hasDetails ? (
        <>
          <button
            type="button"
            className="flow-notice-summary"
            aria-expanded={open}
            onClick={() => setOpen((current) => !current)}
          >
            <span className="flow-notice-caret" aria-hidden="true">
              {open ? '▾' : '▸'}
            </span>
            <span className="flow-notice-summary-text">{title}</span>
          </button>
          <FailureActionLinks links={links} isEn={resolvedIsEn} />
          {open && (
            <div className="flow-inside">
              {body && (
                <p className="flow-lines">
                  <LinkifiedText text={body} />
                </p>
              )}
              <NoticeDetailValue title={detailTitle} value={notice.detail} />
            </div>
          )}
        </>
      ) : (
        <>
          <div className="flow-notice-head">{title}</div>
          <FailureActionLinks links={links} isEn={resolvedIsEn} />
        </>
      )}
    </div>
  );
});

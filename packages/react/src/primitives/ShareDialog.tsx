import { useCallback, useEffect, useState } from 'react';
import type {
  IssuedSessionGrant,
  SessionGrantSummary,
  SessionShare,
  ShareMode,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import {
  copyToClipboard,
  formatDateTime,
  formatError,
  generateRandomPassword,
  isExpectedCapabilityStatus,
  usePierClient,
  type PierConnectionProps,
  type PierLocale,
} from './shared.ts';

export type PierShareDialogClient = Partial<
  Pick<
    PierClient,
    | 'listSessionShares'
    | 'createSessionShare'
    | 'updateSessionSharePassword'
    | 'revokeSessionShare'
    | 'issueSessionGrant'
    | 'listSessionGrants'
    | 'revokeSessionGrant'
  >
>;

export type PierShareTab = 'shares' | 'grants';

export interface PierShareDialogProps extends PierConnectionProps<PierShareDialogClient> {
  /** Session ID to share or issue capability grants for. */
  sessionId: string;
  /** Optional display title for the target session. */
  sessionTitle?: string;
  /** Whether the dialog is open (default true). */
  open?: boolean;
  /** Render inline as an embedded panel instead of a fixed modal overlay (default false). */
  inline?: boolean;
  /** Initial active tab (`'shares'` for passworded links, `'grants'` for capability tokens). */
  defaultTab?: PierShareTab;
  /** Base origin used to format shareable links (defaults to `hubOrigin` or current window origin). */
  shareOrigin?: string;
  /** UI language (default `'zh'`). */
  locale?: PierLocale;
  onShareCreated?: (share: SessionShare) => void;
  onShareRevoked?: (shareId: string) => void;
  onGrantIssued?: (grant: IssuedSessionGrant) => void;
  onGrantRevoked?: (grantId: string) => void;
  onClose?: () => void;
  onError?: (error: Error) => void;
  className?: string;
}

const SHARE_TTL_OPTIONS: ReadonlyArray<{ hours: number | null; zh: string; en: string }> = [
  { hours: 24, zh: '24 小时', en: '24 hours' },
  { hours: 168, zh: '7 天', en: '7 days' },
  { hours: null, zh: '永久有效', en: 'No expiry' },
];

const GRANT_TTL_OPTIONS: ReadonlyArray<{ seconds: number; zh: string; en: string }> = [
  { seconds: 3600, zh: '1 小时', en: '1 hour' },
  { seconds: 86_400, zh: '24 小时', en: '24 hours' },
  { seconds: 604_800, zh: '7 天', en: '7 days' },
  { seconds: 2_592_000, zh: '30 天', en: '30 days' },
];

export function PierShareDialog({
  client: givenClient,
  hubOrigin,
  token,
  fetch: customFetch,
  theme,
  sessionId,
  sessionTitle,
  open = true,
  inline = false,
  defaultTab = 'shares',
  shareOrigin,
  locale = 'zh',
  onShareCreated,
  onShareRevoked,
  onGrantIssued,
  onGrantRevoked,
  onClose,
  onError,
  className,
}: PierShareDialogProps) {
  const isEn = locale === 'en';
  const client = usePierClient(givenClient, hubOrigin, token, customFetch);

  const supportsShares = Boolean(client.listSessionShares && client.createSessionShare);
  const supportsGrants = Boolean(client.listSessionGrants && client.issueSessionGrant);

  const [tab, setTab] = useState<PierShareTab>(() => {
    if (defaultTab === 'grants' && supportsGrants) return 'grants';
    if (defaultTab === 'shares' && supportsShares) return 'shares';
    return supportsGrants && !supportsShares ? 'grants' : 'shares';
  });

  // Share links state
  const [shares, setShares] = useState<SessionShare[]>([]);
  const [shareMode, setShareMode] = useState<ShareMode>('read-only');
  const [shareTtlHours, setShareTtlHours] = useState<number | null>(168);
  const [sharePassword, setSharePassword] = useState('');
  const [createdShare, setCreatedShare] = useState<{
    share: SessionShare;
    password: string;
  } | null>(null);
  const [rekeyId, setRekeyId] = useState('');
  const [rekeyPassword, setRekeyPassword] = useState('');

  // Capability grants state
  const [grants, setGrants] = useState<SessionGrantSummary[]>([]);
  const [grantMode, setGrantMode] = useState<ShareMode>('read-only');
  const [grantTtlSeconds, setGrantTtlSeconds] = useState(3600);
  const [grantSubject, setGrantSubject] = useState('');
  const [issuedGrant, setIssuedGrant] = useState<IssuedSessionGrant | null>(null);

  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [copiedKey, setCopiedKey] = useState('');

  const originBase = (
    shareOrigin ??
    hubOrigin ??
    (typeof location !== 'undefined' ? location.origin : '')
  ).replace(/\/+$/, '');

  const buildShareUrl = (shareId: string) => `${originBase}/#share=${shareId}`;

  useEffect(() => {
    if (!open || inline || !onClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, inline, onClose, busy]);

  const load = useCallback(async () => {
    if (!open || !sessionId) return;
    setLoading(true);
    setError('');
    try {
      const [shareResult, grantResult] = await Promise.allSettled([
        client.listSessionShares ? client.listSessionShares(sessionId) : Promise.resolve([]),
        client.listSessionGrants ? client.listSessionGrants(sessionId) : Promise.resolve([]),
      ]);
      if (shareResult.status === 'fulfilled') setShares(shareResult.value);
      if (grantResult.status === 'fulfilled') setGrants(grantResult.value);
      const shareErr =
        shareResult.status === 'rejected' && !isExpectedCapabilityStatus(shareResult.reason)
          ? shareResult.reason
          : undefined;
      const grantErr =
        grantResult.status === 'rejected' && !isExpectedCapabilityStatus(grantResult.reason)
          ? grantResult.reason
          : undefined;
      const bothFailed =
        shareResult.status === 'rejected' &&
        grantResult.status === 'rejected' &&
        shareResult.reason;
      const firstError = shareErr ?? grantErr ?? bothFailed;
      if (firstError) throw firstError;
    } catch (cause) {
      const err = new Error(
        formatError(cause, isEn ? 'Failed to load sharing state' : '读取分享状态失败'),
      );
      setError(err.message);
      onError?.(err);
    } finally {
      setLoading(false);
    }
  }, [open, sessionId, client, isEn, onError]);

  useEffect(() => {
    setCreatedShare(null);
    setIssuedGrant(null);
    setNotice('');
    void load();
  }, [load]);

  const triggerCopy = (key: string, text: string) => {
    void copyToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? '' : prev)), 1800);
    });
  };

  const handleCreateShare = async () => {
    if (!client.createSessionShare || busy) return;
    const secret = sharePassword.trim();
    if (secret.length < 6) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const share = await client.createSessionShare(sessionId, {
        password: secret,
        mode: shareMode,
        ttlHours: shareTtlHours,
      });
      setCreatedShare({ share, password: secret });
      setSharePassword('');
      onShareCreated?.(share);
      await load();
    } catch (cause) {
      const err = new Error(
        formatError(cause, isEn ? 'Failed to create share link' : '创建分享链接失败'),
      );
      setError(err.message);
      onError?.(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRekeyShare = async (shareId: string) => {
    if (!client.updateSessionSharePassword || busy) return;
    const secret = rekeyPassword.trim();
    if (secret.length < 6) return;
    setBusy(true);
    setError('');
    try {
      await client.updateSessionSharePassword(sessionId, shareId, secret);
      if (createdShare?.share.id === shareId) {
        setCreatedShare({ ...createdShare, password: secret });
      }
      setRekeyId('');
      setRekeyPassword('');
      setNotice(
        isEn
          ? 'Password updated. Existing visitors must re-authenticate.'
          : '口令已更新，原访客需重新验证。',
      );
    } catch (cause) {
      const err = new Error(
        formatError(cause, isEn ? 'Failed to update password' : '更新分享口令失败'),
      );
      setError(err.message);
      onError?.(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeShare = async (shareId: string) => {
    if (!client.revokeSessionShare || busy) return;
    setBusy(true);
    setError('');
    try {
      await client.revokeSessionShare(sessionId, shareId);
      if (createdShare?.share.id === shareId) setCreatedShare(null);
      setNotice(isEn ? 'Share link revoked.' : '已撤销该分享链接。');
      onShareRevoked?.(shareId);
      await load();
    } catch (cause) {
      const err = new Error(
        formatError(cause, isEn ? 'Failed to revoke share link' : '撤销分享链接失败'),
      );
      setError(err.message);
      onError?.(err);
    } finally {
      setBusy(false);
    }
  };

  const handleIssueGrant = async () => {
    if (!client.issueSessionGrant || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const grant = await client.issueSessionGrant(sessionId, {
        mode: grantMode,
        ttlSeconds: grantTtlSeconds,
        ...(grantSubject.trim() && { subject: grantSubject.trim() }),
      });
      setIssuedGrant(grant);
      setGrantSubject('');
      onGrantIssued?.(grant);
      await load();
    } catch (cause) {
      const err = new Error(
        formatError(cause, isEn ? 'Failed to issue session grant' : '签发会话授权令牌失败'),
      );
      setError(err.message);
      onError?.(err);
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeGrant = async (grantId: string) => {
    if (!client.revokeSessionGrant || busy) return;
    setBusy(true);
    setError('');
    try {
      await client.revokeSessionGrant(sessionId, grantId);
      if (issuedGrant?.grantId === grantId) setIssuedGrant(null);
      setNotice(isEn ? 'Capability grant revoked.' : '已撤销该会话授权令牌。');
      onGrantRevoked?.(grantId);
      await load();
    } catch (cause) {
      const err = new Error(
        formatError(cause, isEn ? 'Failed to revoke grant' : '撤销授权令牌失败'),
      );
      setError(err.message);
      onError?.(err);
    } finally {
      setBusy(false);
    }
  };

  if (!open) return null;

  const panel = (
    <section
      data-pier-ui=""
      data-pier-primitive="share-dialog"
      data-pier-theme={theme}
      role={inline ? 'region' : 'dialog'}
      aria-modal={inline ? undefined : true}
      aria-label={isEn ? 'Share Session' : '分享会话'}
      className={
        (inline ? 'pier-card pier-dialog-inline' : 'pier-dialog-card') +
        (className ? ` ${className}` : '')
      }
    >
      <header className="pier-card-head">
        <div className="pier-card-head-title">
          <h3>{isEn ? 'Share Session' : '会话分享与授权'}</h3>
          {sessionTitle && (
            <span className="pier-muted-text pier-truncate" title={sessionTitle}>
              {sessionTitle}
            </span>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            className="pier-icon-btn"
            aria-label={isEn ? 'Close' : '关闭'}
            disabled={busy}
            onClick={onClose}
          >
            ×
          </button>
        )}
      </header>

      {supportsShares && supportsGrants && (
        <div className="pier-tabs" role="tablist" aria-label={isEn ? 'Share modes' : '分享方式'}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'shares'}
            data-testid="pier-share-tab-links"
            className={'pier-tab' + (tab === 'shares' ? ' is-active' : '')}
            onClick={() => setTab('shares')}
          >
            {isEn ? `Share Links (${shares.length})` : `口令分享链接 (${shares.length})`}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'grants'}
            data-testid="pier-share-tab-grants"
            className={'pier-tab' + (tab === 'grants' ? ' is-active' : '')}
            onClick={() => setTab('grants')}
          >
            {isEn ? `Session Grants (${grants.length})` : `能力令牌 (${grants.length})`}
          </button>
        </div>
      )}

      {error && (
        <div className="pier-alert is-danger" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="pier-alert is-info" role="status">
          {notice}
        </div>
      )}

      {tab === 'shares' && supportsShares && (
        <div className="pier-stack">
          <form
            className="pier-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleCreateShare();
            }}
          >
            <div
              className="pier-segment"
              role="radiogroup"
              aria-label={isEn ? 'Access mode' : '访问权限'}
            >
              <button
                type="button"
                role="radio"
                aria-checked={shareMode === 'read-only'}
                className={'pier-segment-btn' + (shareMode === 'read-only' ? ' is-active' : '')}
                onClick={() => setShareMode('read-only')}
              >
                <strong>{isEn ? 'Read-only' : '仅查看'}</strong>
                <small>{isEn ? 'Browse transcript & live progress' : '浏览历史与实时进展'}</small>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={shareMode === 'reply'}
                className={'pier-segment-btn' + (shareMode === 'reply' ? ' is-active' : '')}
                onClick={() => setShareMode('reply')}
              >
                <strong>{isEn ? 'Collaborate' : '允许续聊'}</strong>
                <small>
                  {isEn
                    ? 'Send replies (no approvals/cross-session)'
                    : '可追问，仍隔离审批与跨会话'}
                </small>
              </button>
            </div>

            <div
              className="pier-pill-row"
              role="radiogroup"
              aria-label={isEn ? 'Expiration' : '有效期'}
            >
              {SHARE_TTL_OPTIONS.map((opt) => (
                <button
                  key={opt.en}
                  type="button"
                  role="radio"
                  aria-checked={shareTtlHours === opt.hours}
                  className={'pier-chip-btn' + (shareTtlHours === opt.hours ? ' is-active' : '')}
                  onClick={() => setShareTtlHours(opt.hours)}
                >
                  {isEn ? opt.en : opt.zh}
                </button>
              ))}
            </div>

            <div className="pier-field">
              <span>{isEn ? 'Access Password (min 6 chars)' : '访问口令（至少 6 位）'}</span>
              <div className="pier-pair-row">
                <input
                  type="text"
                  className="pier-input"
                  autoComplete="off"
                  data-testid="pier-share-password-input"
                  placeholder={isEn ? 'Enter or generate password' : '输入口令或点击随机生成'}
                  value={sharePassword}
                  disabled={busy}
                  onChange={(e) => setSharePassword(e.target.value)}
                />
                <button
                  type="button"
                  className="pier-btn"
                  disabled={busy}
                  data-testid="pier-share-random-btn"
                  onClick={() => setSharePassword(generateRandomPassword())}
                >
                  {isEn ? 'Generate' : '随机生成'}
                </button>
              </div>
            </div>

            <div className="pier-dialog-actions">
              <button
                type="submit"
                className="pier-btn is-primary"
                data-testid="pier-share-create-btn"
                disabled={busy || sharePassword.trim().length < 6}
              >
                {busy
                  ? isEn
                    ? 'Creating…'
                    : '生成中…'
                  : isEn
                    ? 'Create Share Link'
                    : '生成分享链接'}
              </button>
            </div>
          </form>

          {createdShare && (
            <div className="pier-pair-result" role="status" data-testid="pier-share-created">
              <div className="pier-pair-result-head">
                <strong>
                  {createdShare.share.mode === 'reply'
                    ? isEn
                      ? 'Collaborate link ready'
                      : '可续聊分享链接已生成'
                    : isEn
                      ? 'Read-only link ready'
                      : '只读分享链接已生成'}
                </strong>
                <span>{formatDateTime(createdShare.share.expiresAt, locale)}</span>
              </div>
              <div className="pier-code-copy-row">
                <code>{buildShareUrl(createdShare.share.id)}</code>
                <button
                  type="button"
                  className="pier-btn"
                  onClick={() => triggerCopy('share-url', buildShareUrl(createdShare.share.id))}
                >
                  {copiedKey === 'share-url'
                    ? isEn
                      ? 'Copied'
                      : '已复制'
                    : isEn
                      ? 'Copy URL'
                      : '复制链接'}
                </button>
              </div>
              <div className="pier-code-copy-row">
                <code>{createdShare.password}</code>
                <button
                  type="button"
                  className="pier-btn is-primary"
                  onClick={() =>
                    triggerCopy(
                      'share-bundle',
                      `${buildShareUrl(createdShare.share.id)}\nPassword: ${createdShare.password}`,
                    )
                  }
                >
                  {copiedKey === 'share-bundle'
                    ? isEn
                      ? 'Copied bundle'
                      : '已复制链接与口令'
                    : isEn
                      ? 'Copy URL + Password'
                      : '复制链接与口令'}
                </button>
              </div>
            </div>
          )}

          <div className="pier-section">
            <div className="pier-section-title">
              <span>{isEn ? 'Active Share Links' : '已创建的分享链接'}</span>
              <small>{shares.length}</small>
            </div>
            {loading && shares.length === 0 ? (
              <div className="pier-empty-note">{isEn ? 'Loading…' : '加载中…'}</div>
            ) : shares.length === 0 ? (
              <div className="pier-empty-box">
                {isEn ? 'No active share links yet.' : '当前会话暂无有效分享链接。'}
              </div>
            ) : (
              <ul className="pier-list" role="list" data-testid="pier-share-list">
                {shares.map((item) => {
                  const url = buildShareUrl(item.id);
                  const isRekeying = rekeyId === item.id;
                  return (
                    <li key={item.id} className="pier-share-item">
                      <div className="pier-share-item-top">
                        <span
                          className={`pier-tag ${item.mode === 'reply' ? 'is-info' : 'is-muted'}`}
                        >
                          {item.mode === 'reply'
                            ? isEn
                              ? 'Collaborate'
                              : '允许续聊'
                            : isEn
                              ? 'Read-only'
                              : '仅查看'}
                        </span>
                        <span className="pier-muted-text">
                          {formatDateTime(item.expiresAt, locale)}
                        </span>
                        <div className="pier-share-item-actions">
                          <button
                            type="button"
                            className="pier-btn is-subtle"
                            onClick={() => triggerCopy(item.id, url)}
                          >
                            {copiedKey === item.id
                              ? isEn
                                ? 'Copied'
                                : '已复制'
                              : isEn
                                ? 'Copy'
                                : '复制'}
                          </button>
                          {client.updateSessionSharePassword && (
                            <button
                              type="button"
                              className="pier-btn is-subtle"
                              onClick={() => {
                                setRekeyId(isRekeying ? '' : item.id);
                                setRekeyPassword('');
                              }}
                            >
                              {isRekeying ? (isEn ? 'Cancel' : '取消') : isEn ? 'Password' : '改密'}
                            </button>
                          )}
                          {client.revokeSessionShare && (
                            <button
                              type="button"
                              className="pier-btn is-danger-ghost"
                              disabled={busy}
                              data-testid="pier-share-revoke"
                              onClick={() => void handleRevokeShare(item.id)}
                            >
                              {isEn ? 'Revoke' : '撤销'}
                            </button>
                          )}
                        </div>
                      </div>
                      <code className="pier-share-url">{url}</code>
                      {isRekeying && (
                        <form
                          className="pier-inline-form"
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleRekeyShare(item.id);
                          }}
                        >
                          <input
                            type="text"
                            className="pier-input"
                            placeholder={isEn ? 'New password (min 6)' : '新口令（至少 6 位）'}
                            value={rekeyPassword}
                            disabled={busy}
                            onChange={(e) => setRekeyPassword(e.target.value)}
                          />
                          <button
                            type="submit"
                            className="pier-btn is-primary"
                            disabled={busy || rekeyPassword.trim().length < 6}
                          >
                            {isEn ? 'Save' : '保存'}
                          </button>
                        </form>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}

      {tab === 'grants' && supportsGrants && (
        <div className="pier-stack">
          <form
            className="pier-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleIssueGrant();
            }}
          >
            <div
              className="pier-segment"
              role="radiogroup"
              aria-label={isEn ? 'Grant scope' : '令牌权限'}
            >
              <button
                type="button"
                role="radio"
                aria-checked={grantMode === 'read-only'}
                className={'pier-segment-btn' + (grantMode === 'read-only' ? ' is-active' : '')}
                onClick={() => setGrantMode('read-only')}
              >
                <strong>{isEn ? 'Read-only Grant' : '只读能力令牌'}</strong>
                <small>
                  {isEn ? 'Passwordless scoped token for embed viewing' : '免口令嵌入查看单会话'}
                </small>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={grantMode === 'reply'}
                className={'pier-segment-btn' + (grantMode === 'reply' ? ' is-active' : '')}
                onClick={() => setGrantMode('reply')}
              >
                <strong>{isEn ? 'Reply Grant' : '协作能力令牌'}</strong>
                <small>
                  {isEn ? 'Passwordless scoped token allowing replies' : '免口令嵌入查看与追问'}
                </small>
              </button>
            </div>

            <div
              className="pier-pill-row"
              role="radiogroup"
              aria-label={isEn ? 'Token TTL' : '令牌有效期'}
            >
              {GRANT_TTL_OPTIONS.map((opt) => (
                <button
                  key={opt.seconds}
                  type="button"
                  role="radio"
                  aria-checked={grantTtlSeconds === opt.seconds}
                  className={
                    'pier-chip-btn' + (grantTtlSeconds === opt.seconds ? ' is-active' : '')
                  }
                  onClick={() => setGrantTtlSeconds(opt.seconds)}
                >
                  {isEn ? opt.en : opt.zh}
                </button>
              ))}
            </div>

            <label className="pier-field">
              <span>
                {isEn ? 'Subject / Audit Label (optional)' : '授权标识 / 用途备注（可选）'}
              </span>
              <input
                type="text"
                className="pier-input"
                data-testid="pier-grant-subject-input"
                placeholder={
                  isEn ? 'e.g. reviewer-portal or ci-embed' : '例如：review-panel 或 嵌入式协作者'
                }
                value={grantSubject}
                disabled={busy}
                onChange={(e) => setGrantSubject(e.target.value)}
              />
            </label>

            <div className="pier-dialog-actions">
              <button
                type="submit"
                className="pier-btn is-primary"
                data-testid="pier-grant-issue-btn"
                disabled={busy}
              >
                {busy
                  ? isEn
                    ? 'Issuing…'
                    : '签发中…'
                  : isEn
                    ? 'Issue SessionGrant'
                    : '签发能力令牌'}
              </button>
            </div>
          </form>

          {issuedGrant && (
            <div className="pier-pair-result" role="status" data-testid="pier-grant-issued">
              <div className="pier-pair-result-head">
                <strong>{isEn ? 'SessionGrant Token Issued' : 'SessionGrant 令牌已签发'}</strong>
                <span>{formatDateTime(issuedGrant.expiresAt, locale)}</span>
              </div>
              <div className="pier-code-copy-row">
                <code>{issuedGrant.token}</code>
                <button
                  type="button"
                  className="pier-btn is-primary"
                  onClick={() => triggerCopy('grant-token', issuedGrant.token)}
                >
                  {copiedKey === 'grant-token'
                    ? isEn
                      ? 'Copied'
                      : '已复制'
                    : isEn
                      ? 'Copy Token'
                      : '复制令牌'}
                </button>
              </div>
              <p className="pier-help-text">
                {isEn ? (
                  'Store this bearer token now; it is only displayed once.'
                ) : (
                  <>
                    明文令牌仅展示这一次，请妥善保存用于{' '}
                    <code>{'<PierSessionEmbed token={...} />'}</code>。
                  </>
                )}
              </p>
            </div>
          )}

          <div className="pier-section">
            <div className="pier-section-title">
              <span>{isEn ? 'Active Session Grants' : '有效能力令牌'}</span>
              <small>{grants.length}</small>
            </div>
            {loading && grants.length === 0 ? (
              <div className="pier-empty-note">{isEn ? 'Loading…' : '加载中…'}</div>
            ) : grants.length === 0 ? (
              <div className="pier-empty-box">
                {isEn ? 'No active capability grants.' : '当前暂无有效能力令牌。'}
              </div>
            ) : (
              <ul className="pier-list" role="list" data-testid="pier-grant-list">
                {grants.map((grant) => (
                  <li key={grant.grantId} className="pier-share-item">
                    <div className="pier-share-item-top">
                      <span
                        className={`pier-tag ${grant.mode === 'reply' ? 'is-info' : 'is-muted'}`}
                      >
                        {grant.mode === 'reply'
                          ? isEn
                            ? 'Collaborate'
                            : '允许续聊'
                          : isEn
                            ? 'Read-only'
                            : '仅查看'}
                      </span>
                      {grant.subject && (
                        <strong className="pier-grant-subject">{grant.subject}</strong>
                      )}
                      <span className="pier-muted-text">
                        {formatDateTime(grant.expiresAt, locale)}
                      </span>
                      {client.revokeSessionGrant && (
                        <div className="pier-share-item-actions">
                          <button
                            type="button"
                            className="pier-btn is-danger-ghost"
                            disabled={busy}
                            data-testid="pier-grant-revoke"
                            onClick={() => void handleRevokeGrant(grant.grantId)}
                          >
                            {isEn ? 'Revoke' : '撤销'}
                          </button>
                        </div>
                      )}
                    </div>
                    <code className="pier-share-url">{grant.grantId}</code>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );

  if (inline) return panel;

  return (
    <div
      data-pier-ui=""
      data-pier-theme={theme}
      className="pier-dialog-overlay"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose?.();
      }}
    >
      {panel}
    </div>
  );
}

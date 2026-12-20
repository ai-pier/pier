import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Session, SessionShare, ShareMode } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { isMobileNavViewport } from './mobile/useMobileNavStack.ts';
import { Icon } from './Icon.tsx';
import { problem } from './environment.ts';

function randomSharePassword(length = 12) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

function shareUrl(shareId: string) {
  return location.origin + '/#share=' + shareId;
}

const fullDateTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function formatExpiry(expiresAt: string | null) {
  if (!expiresAt) return '永久有效';
  const at = new Date(expiresAt);
  if (Number.isNaN(at.getTime())) return '限时有效';
  return fullDateTime.format(at) + ' 到期';
}

const ttlOptions: ReadonlyArray<{ label: string; hours: number | null }> = [
  { label: '24 小时', hours: 24 },
  { label: '7 天', hours: 168 },
  { label: '永久有效', hours: null },
];

export function ShareDialog({
  client,
  session,
  close,
}: {
  client: PierClient;
  session: Session;
  close(): void;
}) {
  const cache = useQueryClient();
  const shares = useQuery({
    queryKey: ['session-shares', session.id],
    queryFn: ({ signal }) => client.listSessionShares(session.id, { signal }),
    retry: false,
  });

  const [mode, setMode] = useState<ShareMode>('read-only');
  const [ttlHours, setTtlHours] = useState<number | null>(168);
  const [password, setPassword] = useState('');
  const [created, setCreated] = useState<{ share: SessionShare; password: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [nextPassword, setNextPassword] = useState('');

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') close();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);

  const createMutation = useMutation({
    mutationFn: async () => {
      const secret = password.trim();
      const share = await client.createSessionShare(session.id, {
        password: secret,
        mode,
        ttlHours,
      });
      return { share, password: secret };
    },
    onSuccess: (result) => {
      setCreated(result);
      setPassword('');
      setStatusMessage('');
      if (isMobileNavViewport() && typeof navigator.share === 'function') {
        void shareLink(result.share.id);
      }
      void cache.invalidateQueries({ queryKey: ['session-shares', session.id] });
    },
  });

  const updatePasswordMutation = useMutation({
    mutationFn: ({ shareId, secret }: { shareId: string; secret: string }) =>
      client.updateSessionSharePassword(session.id, shareId, secret),
    onSuccess: (_data, vars) => {
      if (created?.share.id === vars.shareId) {
        setCreated({ ...created, password: vars.secret });
      }
      setEditingId(null);
      setNextPassword('');
      setStatusMessage('分享密码已更新，原有访客需使用新密码重新进入。');
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (shareId: string) => client.revokeSessionShare(session.id, shareId),
    onSuccess: (_data, shareId) => {
      if (created?.share.id === shareId) setCreated(null);
      if (editingId === shareId) {
        setEditingId(null);
        setNextPassword('');
      }
      setStatusMessage('已撤销该分享链接，访客访问已立即终止。');
      void cache.invalidateQueries({ queryKey: ['session-shares', session.id] });
    },
  });

  async function shareLink(id: string) {
    try {
      await navigator.share({ url: shareUrl(id) });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        setStatusMessage('已取消系统分享，仍可复制链接。');
      } else {
        setStatusMessage('系统分享失败，仍可复制链接。' + problem(error));
      }
    }
  }

  function copyText(key: string, text: string) {
    if (!navigator.clipboard) return setStatusMessage('剪贴板不可用，请手动复制。');
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopiedKey(key);
        setTimeout(() => setCopiedKey((current) => (current === key ? '' : current)), 1800);
      },
      (error: unknown) => setStatusMessage(problem(error)),
    );
  }

  const error =
    shares.error || createMutation.error || updatePasswordMutation.error || revokeMutation.error;
  const trimmedPassword = password.trim();
  const canCreate = trimmedPassword.length >= 6 && !createMutation.isPending;

  return (
    <div
      className="new-session-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-dialog-title"
        className="new-session share-panel"
      >
        <header>
          <div className="share-panel-head">
            <h2 id="share-dialog-title">分享当前会话</h2>
            <p className="share-panel-sub" title={session.title}>
              {session.title || '未命名会话'} ·
              访客验证密码后仅能访问这一段会话，无法查看其他会话或设备
            </p>
          </div>
          <button type="button" aria-label="关闭" onClick={close}>
            ×
          </button>
        </header>

        {error && (
          <p role="alert" className="problem">
            {problem(error)}
          </p>
        )}

        <form
          className="share-create-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (canCreate) createMutation.mutate();
          }}
        >
          <div className="share-field">
            <span className="share-field-label">访问权限</span>
            <div className="share-segment" role="radiogroup" aria-label="分享权限">
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'read-only'}
                className={mode === 'read-only' ? 'is-active' : undefined}
                onClick={() => setMode('read-only')}
              >
                <strong>仅查看（默认）</strong>
                <small>可浏览历史与实时进展，不可发送消息</small>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={mode === 'reply'}
                className={mode === 'reply' ? 'is-active' : undefined}
                onClick={() => setMode('reply')}
              >
                <strong>允许续聊</strong>
                <small>可继续追问，仍禁止权限审批与跨会话访问</small>
              </button>
            </div>
          </div>

          <div className="share-field">
            <span className="share-field-label">有效期</span>
            <div className="share-ttl-row" role="radiogroup" aria-label="分享有效期">
              {ttlOptions.map((option) => (
                <button
                  key={option.label}
                  type="button"
                  role="radio"
                  aria-checked={ttlHours === option.hours}
                  className={'share-pill-btn' + (ttlHours === option.hours ? ' is-active' : '')}
                  onClick={() => setTtlHours(option.hours)}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>

          <div className="share-field">
            <label htmlFor="share-create-password" className="share-field-label">
              访问密码（至少 6 位）
            </label>
            <div className="share-password-row">
              <input
                id="share-create-password"
                type="text"
                autoComplete="off"
                placeholder="输入自定义密码或点击右侧随机生成"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                disabled={createMutation.isPending}
              />
              <button
                type="button"
                className="btn"
                onClick={() => setPassword(randomSharePassword())}
                disabled={createMutation.isPending}
              >
                随机生成
              </button>
            </div>
          </div>

          <div className="share-create-actions">
            <button type="submit" className="btn btn-primary" disabled={!canCreate}>
              <Icon name="share" size={14} />
              <span>{createMutation.isPending ? '正在生成…' : '生成分享链接'}</span>
            </button>
          </div>
        </form>

        {created && (
          <div className="share-created-card" role="status" data-testid="share-created-card">
            <div className="share-created-top">
              <strong>已生成{created.share.mode === 'reply' ? '可续聊' : '只读'}分享链接</strong>
              <span>{formatExpiry(created.share.expiresAt)}</span>
            </div>
            <div className="share-created-row">
              <span>链接</span>
              <code data-testid="share-created-url">{shareUrl(created.share.id)}</code>
            </div>
            <div className="share-created-row">
              <span>密码</span>
              <code data-testid="share-created-password">{created.password}</code>
            </div>
            <p className="share-created-note">
              服务端仅保存密码哈希，关闭弹窗后无法再次查看明文密码；忘记密码时可直接在下方改密。
            </p>
            <div className="share-created-actions">
              <button
                type="button"
                className="btn"
                onClick={() => copyText('created-url', shareUrl(created.share.id))}
              >
                <Icon name="link" size={13} />
                <span>{copiedKey === 'created-url' ? '已复制链接' : '复制链接'}</span>
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  copyText(
                    'created-bundle',
                    `会话：${session.title || '未命名会话'}\n链接：${shareUrl(created.share.id)}\n密码：${created.password}`,
                  )
                }
              >
                <Icon name="copy" size={13} />
                <span>
                  {copiedKey === 'created-bundle' ? '已复制链接和密码' : '复制链接和密码'}
                </span>
              </button>
            </div>
          </div>
        )}

        {statusMessage && (
          <p role="status" className="share-status-note">
            {statusMessage}
          </p>
        )}

        <section className="share-list-section" aria-label="已创建的分享">
          <div className="share-list-head">
            <h3>已创建的分享</h3>
            <span>{shares.data ? `${shares.data.length} 条有效` : ''}</span>
          </div>
          {shares.isPending ? (
            <p className="share-list-empty">正在读取分享列表…</p>
          ) : !shares.data?.length ? (
            <p className="share-list-empty">当前会话还没有对外分享链接。</p>
          ) : (
            <ul className="share-list">
              {shares.data.map((item) => {
                const url = shareUrl(item.id);
                const isEditing = editingId === item.id;
                return (
                  <li key={item.id} className="share-list-item">
                    <div className="share-list-main">
                      <div className="share-list-meta">
                        <span className="tier-tag">
                          {item.mode === 'reply' ? '允许续聊' : '仅查看'}
                        </span>
                        <span>{formatExpiry(item.expiresAt)}</span>
                      </div>
                      <code className="share-list-url">{url}</code>
                    </div>
                    <div className="share-list-actions">
                      <button type="button" className="btn" onClick={() => copyText(item.id, url)}>
                        {copiedKey === item.id ? '已复制' : '复制链接'}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          if (isEditing) {
                            setEditingId(null);
                            setNextPassword('');
                          } else {
                            setEditingId(item.id);
                            setNextPassword('');
                          }
                        }}
                      >
                        {isEditing ? '取消' : '改密'}
                      </button>
                      <button
                        type="button"
                        className="btn share-revoke-btn"
                        disabled={revokeMutation.isPending}
                        onClick={() => revokeMutation.mutate(item.id)}
                      >
                        撤销
                      </button>
                    </div>
                    {isEditing && (
                      <form
                        className="share-rekey-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          const secret = nextPassword.trim();
                          if (secret.length < 6 || updatePasswordMutation.isPending) return;
                          updatePasswordMutation.mutate({ shareId: item.id, secret });
                        }}
                      >
                        <input
                          type="text"
                          autoComplete="off"
                          aria-label="新的分享密码"
                          placeholder="输入新密码（至少 6 位）"
                          value={nextPassword}
                          onChange={(event) => setNextPassword(event.target.value)}
                          disabled={updatePasswordMutation.isPending}
                        />
                        <button
                          type="button"
                          className="btn"
                          onClick={() => setNextPassword(randomSharePassword())}
                        >
                          随机
                        </button>
                        <button
                          type="submit"
                          className="btn btn-primary"
                          disabled={
                            nextPassword.trim().length < 6 || updatePasswordMutation.isPending
                          }
                        >
                          保存新密码
                        </button>
                      </form>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </section>
    </div>
  );
}

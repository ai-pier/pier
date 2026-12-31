import { useEffect, useRef, useState } from 'react';
import { PierClientError } from '@ai-pier/sdk';
import { BrandMark } from './AgentLogo.tsx';
import { Icon } from './Icon.tsx';
import { authApiUrl, broadcastAuthToken } from './auth-session.ts';
import { clearLegacyAuthKeys, securePasswordPage, storeToken } from './environment.ts';

async function requestLocalAccess(path: string, body: object, signal: AbortSignal) {
  const response = await fetch(authApiUrl('api/access/local' + path), {
    method: 'POST',
    credentials: 'same-origin',
    mode: 'same-origin',
    referrerPolicy: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = (await response.json().catch(() => ({}))) as {
    token?: unknown;
    error?: { code?: string; message?: string };
  };
  if (!response.ok)
    throw new PierClientError(
      result.error?.code ?? 'http_error',
      result.error?.message ?? '本机授权未完成。',
      response.status,
    );
  if (typeof result.token !== 'string') throw new Error('工作区未返回有效的访问凭证。');
  return result as { token: string };
}

export function AccessGate({
  message,
  opening,
  onGranted,
}: {
  message?: string;
  opening?: boolean;
  onGranted(token: string): void;
}) {
  const [availability, setAvailability] = useState<'checking' | 'available' | 'unavailable'>(() =>
    location.hostname === '127.0.0.1' && location.protocol === 'http:' ? 'checking' : 'unavailable',
  );
  const [code, setCode] = useState<string>();
  const [passwordEnabled, setPasswordEnabled] = useState(false);
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [localError, setLocalError] = useState<string>();
  const pending = useRef<AbortController>(undefined);

  useEffect(() => {
    if (availability !== 'checking' || opening) return;
    const controller = new AbortController();
    async function prepare() {
      const { signal } = controller;
      const response = await fetch(authApiUrl('api/access/local'), {
        signal,
        credentials: 'same-origin',
        mode: 'same-origin',
        cache: 'no-store',
      });
      const data = response.ok
        ? ((await response.json().catch(() => ({}))) as { available?: unknown })
        : undefined;
      if (!signal.aborted) setAvailability(data?.available === true ? 'available' : 'unavailable');
    }
    void prepare().catch((error: unknown) => {
      if (!controller.signal.aborted) {
        console.debug('[ai-pier] local approval probe skipped:', error);
        setAvailability('unavailable');
      }
    });
    return () => controller.abort();
  }, [availability, opening]);

  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(authApiUrl('api/access/password/status'), {
      signal: controller.signal,
      credentials: 'same-origin',
      mode: 'same-origin',
      cache: 'no-store',
    })
      .then((response) => (response.ok ? response.json() : undefined))
      .then((result) => {
        if (!controller.signal.aborted) setPasswordEnabled(result?.enabled === true);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          console.debug('[ai-pier] password status probe skipped:', error);
        }
      });
    return () => controller.abort();
  }, []);

  async function login() {
    if (loggingIn || !securePasswordPage()) return;
    setLoggingIn(true);
    setLoginError('');
    try {
      const response = await fetch(authApiUrl('api/access/password/login'), {
        method: 'POST',
        credentials: 'same-origin',
        mode: 'same-origin',
        referrerPolicy: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const result = (await response.json().catch(() => ({}))) as {
        token?: unknown;
        error?: { code?: string; message?: string };
      };
      if (!response.ok) {
        const baseMessage = result.error?.message ?? '登录失败，请重试。';
        if (result.error?.code === 'origin_denied') {
          throw new Error(
            `${baseMessage}若在移动端内嵌或第三方浏览器中登录受阻，请尝试改用 Safari 打开，或检查代理与 HTTPS 证书设置。`,
          );
        }
        throw new Error(baseMessage);
      }
      if (typeof result.token !== 'string') throw new Error('工作区未返回有效的访问凭证。');
      setPassword('');
      storeToken(result.token);
      clearLegacyAuthKeys();
      broadcastAuthToken(result.token);
      onGranted(result.token);
    } catch (error) {
      setLoginError(error instanceof Error ? error.message : '登录失败，请重试。');
    } finally {
      setLoggingIn(false);
    }
  }

  async function confirmOnMac() {
    if (pending.current || opening) return;
    const controller = new AbortController();
    const requestCode = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(
      6,
      '0',
    );
    pending.current = controller;
    setLocalError(undefined);
    setCode(requestCode);
    try {
      const { token } = await requestLocalAccess('', { code: requestCode }, controller.signal);
      if (controller.signal.aborted) return;
      storeToken(token);
      clearLegacyAuthKeys();
      broadcastAuthToken(token);
      onGranted(token);
    } catch (error) {
      if (!controller.signal.aborted)
        setLocalError(
          error instanceof PierClientError
            ? error.message
            : '本机授权未完成，请在 Mac 上重新确认。',
        );
    } finally {
      pending.current = undefined;
      if (!controller.signal.aborted) setCode(undefined);
    }
  }

  return (
    <div className="gate-shell">
      <main className="gate">
        <div className="gate-brand">
          <BrandMark size={34} />
          <div className="gate-brand-meta">
            <strong lang="en">AI Pier</strong>
            <small>开放的多设备 Agent 指挥作战底座</small>
          </div>
        </div>
        <h1>{passwordEnabled ? '登录会话工作区' : '打开本机的会话工作区'}</h1>
        {opening || availability === 'checking' ? (
          <p role="status">正在打开会话工作区…</p>
        ) : passwordEnabled ? (
          <p>输入工作区密码，连接你的多设备 Agent 会话、跨设备 @ 上下文传递与网状协作。</p>
        ) : availability === 'available' ? (
          <p>在 Mac 上确认一次，即可在此浏览器查看和续聊会话。</p>
        ) : (
          <p>请用启动 Pier 时打开的页面，或使用工作区提供的一次性授权链接。</p>
        )}
        {(localError || message) && <p role="alert">{localError ?? message}</p>}
        {passwordEnabled && (
          <form
            className="password-form"
            onSubmit={(event) => {
              event.preventDefault();
              void login();
            }}
          >
            <label htmlFor="access-password">工作区密码</label>
            <input
              id="access-password"
              type="password"
              autoComplete="current-password"
              placeholder="输入访问密码"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={loggingIn || !securePasswordPage()}
            />
            {!securePasswordPage() && <p role="alert">请使用 HTTPS 地址访问后输入密码。</p>}
            {loginError && <p role="alert">{loginError}</p>}
            <button
              className="gate-confirm"
              type="submit"
              disabled={loggingIn || !password || !securePasswordPage()}
            >
              {loggingIn ? '正在登录…' : '登录'}
            </button>
          </form>
        )}
        {code && (
          <p role="status">
            请在 Mac 弹窗中核对 <strong>{code}</strong> 并点击「允许」。
          </p>
        )}
        <div className="gate-actions">
          {availability === 'available' && (
            <button
              type="button"
              className="gate-confirm"
              disabled={opening || !!code}
              onClick={() => void confirmOnMac()}
            >
              {code ? '等待在 Mac 上确认…' : '在此 Mac 上确认'}
            </button>
          )}
          <a className="gate-examples" href="/examples/">
            <Icon name="sparkles" size={14} />
            <span>查看功能示例</span>
          </a>
        </div>
        {availability === 'unavailable' && (
          <details className="gate-help">
            <summary>如何获取授权链接</summary>
            <p>
              在运行服务的机器上执行 <code>pier open</code>，源码版可用 <code>pnpm open</code>。
            </p>
          </details>
        )}
      </main>
    </div>
  );
}

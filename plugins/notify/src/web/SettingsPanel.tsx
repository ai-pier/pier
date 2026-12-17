import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import type {
  FeishuAppConfigPublic,
  FeishuBindingPublic,
  FeishuDispatchTarget,
  FeishuDomain,
  NotifyPreferences,
  NotifyStatusSnapshot,
  WebPushSubscriptionPublic,
} from '../model.ts';

interface WorkspaceDeviceSummary {
  id: string;
  name: string;
  online: boolean;
  creationAgents?: string[];
  creationAgentLabels?: Record<string, string>;
}

function base64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
  return output;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]!);
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function errMsg(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof err.message === 'string') {
    return err.message;
  }
  return String(err);
}

export function NotifySettingsPanel({ host, isEn }: { host: PierWebPluginHost; isEn: boolean }) {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [prefs, setPrefs] = useState<NotifyPreferences | null>(null);
  const [status, setStatus] = useState<NotifyStatusSnapshot | null>(null);
  const [subs, setSubs] = useState<WebPushSubscriptionPublic[]>([]);
  const [browserSubFingerprint, setBrowserSubFingerprint] = useState<string>('');
  const [feishuApp, setFeishuApp] = useState<FeishuAppConfigPublic | null>(null);
  const [feishuBinding, setFeishuBinding] = useState<FeishuBindingPublic | null>(null);
  const [pairCode, setPairCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [devices, setDevices] = useState<WorkspaceDeviceSummary[]>([]);

  // Form states
  const [thresholdSec, setThresholdSec] = useState('120');
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');
  const [domain, setDomain] = useState<FeishuDomain>('feishu');
  const [targetMode, setTargetMode] = useState<'session' | 'matter'>('session');
  const [targetDeviceId, setTargetDeviceId] = useState('');
  const [targetAgent, setTargetAgent] = useState('');
  const [targetCwd, setTargetCwd] = useState('');
  const [targetMatterId, setTargetMatterId] = useState('');
  const [targetSupervisorSessionId, setTargetSupervisorSessionId] = useState('');
  const [targetMcp, setTargetMcp] = useState<'read' | 'read-write'>('read');

  const pushSupported =
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [prefRes, subRes, feishuRes, devRes] = await Promise.all([
        host.request<{ preferences: NotifyPreferences; status: NotifyStatusSnapshot }>(
          '/api/notify/preferences',
        ),
        host.request<{ subscriptions: WebPushSubscriptionPublic[] }>('/api/notify/subscriptions'),
        host.request<{ app: FeishuAppConfigPublic; binding: FeishuBindingPublic }>(
          '/api/notify/feishu/binding',
        ),
        host
          .request<{ devices?: WorkspaceDeviceSummary[] }>('/api/workspace/devices')
          .catch(() => ({ devices: [] })),
      ]);
      setPrefs(prefRes.preferences);
      setStatus(prefRes.status);
      setThresholdSec(String(Math.round(prefRes.preferences.longTurnThresholdMs / 1000)));
      setSubs(subRes.subscriptions);
      setFeishuApp(feishuRes.app);
      setFeishuBinding(feishuRes.binding);
      setAppId(feishuRes.app.appId ?? '');
      setDomain(feishuRes.app.domain ?? 'feishu');
      setDevices(devRes.devices ?? []);
      const dt = feishuRes.binding.defaultTarget;
      if (dt) {
        setTargetMode(dt.mode);
        setTargetDeviceId(dt.deviceId ?? '');
        setTargetAgent(dt.agent ?? '');
        setTargetCwd(dt.cwd ?? '');
        setTargetMatterId(dt.mode === 'matter' ? dt.matterId : '');
        setTargetSupervisorSessionId(dt.mode === 'matter' ? (dt.supervisorSessionId ?? '') : '');
        setTargetMcp(dt.pierMcp ?? 'read');
      } else if ((devRes.devices?.length ?? 0) > 0) {
        const first = devRes.devices![0]!;
        setTargetDeviceId(first.id);
        setTargetAgent(first.creationAgents?.[0] ?? '');
      }
      if (pushSupported) {
        try {
          const reg = await navigator.serviceWorker.getRegistration();
          const cur = await reg?.pushManager.getSubscription();
          if (cur?.endpoint && crypto.subtle) {
            setBrowserSubFingerprint(await sha256Hex(cur.endpoint));
          } else {
            setBrowserSubFingerprint('');
          }
        } catch {
          setBrowserSubFingerprint('');
        }
      }
    } catch (err) {
      setFeedback({ kind: 'err', text: errMsg(err) });
    } finally {
      setLoading(false);
    }
  }, [host, pushSupported]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const savePrefs = async (patch: Record<string, unknown>) => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await host.request<{
        preferences: NotifyPreferences;
        status: NotifyStatusSnapshot;
      }>('/api/notify/preferences', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      setPrefs(res.preferences);
      setStatus(res.status);
      setThresholdSec(String(Math.round(res.preferences.longTurnThresholdMs / 1000)));
      setFeedback({
        kind: 'ok',
        text: isEn ? 'Notification preferences saved.' : '通知偏好已保存。',
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  };

  const currentBrowserSub = browserSubFingerprint
    ? subs.find((s) => s.endpointFingerprint === browserSubFingerprint && s.active)
    : undefined;

  const handleToggleBrowserPush = async () => {
    if (!pushSupported) return;
    setBusy(true);
    setFeedback(null);
    try {
      if (currentBrowserSub) {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = await reg?.pushManager.getSubscription();
        if (sub) await sub.unsubscribe().catch(() => undefined);
        await host.request(
          '/api/notify/subscriptions/' + encodeURIComponent(currentBrowserSub.id),
          {
            method: 'DELETE',
          },
        );
        setBrowserSubFingerprint('');
        setFeedback({
          kind: 'ok',
          text: isEn ? 'Browser push disabled.' : '已关闭当前浏览器推送。',
        });
        await loadAll();
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        throw new Error(
          isEn
            ? 'Browser notification permission was denied.'
            : '浏览器未授予通知权限，请在浏览器设置中允许通知。',
        );
      }
      let reg = await navigator.serviceWorker.getRegistration();
      if (!reg) {
        reg = await navigator.serviceWorker.register('./sw.js');
      }
      const readyReg = await navigator.serviceWorker.ready;
      const { publicKey } = await host.request<{ publicKey: string }>('/api/notify/push/key');
      let sub = await readyReg.pushManager.getSubscription();
      if (!sub) {
        sub = await readyReg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlToUint8Array(publicKey),
        });
      }
      const p256dh = arrayBufferToBase64Url(sub.getKey('p256dh'));
      const auth = arrayBufferToBase64Url(sub.getKey('auth'));
      await host.request('/api/notify/subscriptions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          endpoint: sub.endpoint,
          keys: { p256dh, auth },
          userAgent: navigator.userAgent.slice(0, 200),
        }),
      });
      setFeedback({
        kind: 'ok',
        text: isEn ? 'Browser push enabled.' : '当前浏览器 Web Push 已开启。',
      });
      await loadAll();
    } catch (err) {
      setFeedback({ kind: 'err', text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSendTest = async (channel: 'web-push' | 'feishu') => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await host.request<{
        results: Record<string, { delivered: boolean; error?: string; skipped?: boolean }>;
      }>('/api/notify/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel }),
      });
      const r = res.results[channel];
      if (r?.delivered) {
        setFeedback({ kind: 'ok', text: isEn ? 'Test notification sent.' : '测试推送已发送。' });
      } else {
        setFeedback({
          kind: 'err',
          text: r?.error || (isEn ? 'Channel not configured.' : '该通道尚未完成配置或订阅。'),
        });
      }
    } catch (err) {
      setFeedback({ kind: 'err', text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveFeishuApp = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      const payload: Record<string, unknown> = { domain };
      if (appId.trim()) payload.appId = appId.trim();
      if (appSecret.trim()) payload.appSecret = appSecret.trim();
      const res = await host.request<{ app: FeishuAppConfigPublic; binding: FeishuBindingPublic }>(
        '/api/notify/feishu/binding',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      setFeishuApp(res.app);
      setFeishuBinding(res.binding);
      setAppSecret('');
      setFeedback({
        kind: 'ok',
        text: isEn
          ? 'Feishu app settings saved.'
          : '飞书应用配置已保存（密钥已按 0600 私有落盘）。',
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshFeishuStatus = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const feishuRes = await host.request<{
        app: FeishuAppConfigPublic;
        binding: FeishuBindingPublic;
      }>('/api/notify/feishu/binding');
      const wasBound = Boolean(feishuBinding?.bound);
      setFeishuApp(feishuRes.app);
      setFeishuBinding(feishuRes.binding);
      if (!wasBound && feishuRes.binding.bound) {
        setPairCode(null);
        const dt = feishuRes.binding.defaultTarget;
        if (dt) {
          setTargetMode(dt.mode);
          setTargetDeviceId(dt.deviceId ?? '');
          setTargetAgent(dt.agent ?? '');
          setTargetCwd(dt.cwd ?? '');
          setTargetMatterId(dt.mode === 'matter' ? dt.matterId : '');
          setTargetSupervisorSessionId(dt.mode === 'matter' ? (dt.supervisorSessionId ?? '') : '');
          setTargetMcp(dt.pierMcp ?? 'read');
        }
      }
    } catch (err) {
      setFeedback({ kind: 'err', text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleGeneratePairCode = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await host.request<{ code: string; expiresAt: string }>(
        '/api/notify/feishu/pair-code',
        { method: 'POST' },
      );
      setPairCode(res);
    } catch (err) {
      setFeedback({ kind: 'err', text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleUnbindFeishu = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await host.request<{ deleted: boolean; binding: FeishuBindingPublic }>(
        '/api/notify/feishu/binding',
        { method: 'DELETE' },
      );
      setFeishuBinding(res.binding);
      setPairCode(null);
      setFeedback({ kind: 'ok', text: isEn ? 'Feishu account unbound.' : '已解除飞书账号绑定。' });
    } catch (err) {
      setFeedback({ kind: 'err', text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveDefaultTarget = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      const supId = targetSupervisorSessionId.trim();
      if (targetMode === 'matter' && !supId && (!targetAgent.trim() || !targetCwd.trim())) {
        throw new Error(
          isEn
            ? 'Agent and working directory are required when no supervisor session is specified.'
            : '未指定主控会话时，默认事项派单必须填写目标引擎与工作目录。',
        );
      }
      const target: FeishuDispatchTarget =
        targetMode === 'matter'
          ? {
              mode: 'matter',
              matterId: targetMatterId.trim(),
              ...(supId ? { supervisorSessionId: supId } : {}),
              ...(targetDeviceId.trim() ? { deviceId: targetDeviceId.trim() } : {}),
              ...(targetAgent.trim() ? { agent: targetAgent.trim() } : {}),
              ...(targetCwd.trim() ? { cwd: targetCwd.trim() } : {}),
              pierMcp: targetMcp,
            }
          : {
              mode: 'session',
              deviceId: targetDeviceId.trim(),
              agent: targetAgent.trim(),
              cwd: targetCwd.trim(),
              pierMcp: targetMcp,
            };
      const res = await host.request<{ app: FeishuAppConfigPublic; binding: FeishuBindingPublic }>(
        '/api/notify/feishu/binding',
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ defaultTarget: target }),
        },
      );
      setFeishuBinding(res.binding);
      setFeedback({
        kind: 'ok',
        text: isEn ? 'Default Feishu dispatch target saved.' : '飞书私聊默认派单目标已保存。',
      });
    } catch (err) {
      setFeedback({ kind: 'err', text: errMsg(err) });
    } finally {
      setBusy(false);
    }
  };

  if (loading || !prefs || !status) {
    return (
      <div className="notify-settings">
        <div className="notify-card">
          <p className="notify-card-desc">
            {isEn ? 'Loading notification settings…' : '正在加载通知配置…'}
          </p>
        </div>
      </div>
    );
  }

  const selectedDevice = devices.find((d) => d.id === targetDeviceId);
  const availableAgents = selectedDevice?.creationAgents ?? [];

  return (
    <div className="notify-settings">
      {feedback && (
        <div
          className={`notify-feedback ${feedback.kind === 'ok' ? 'is-ok' : 'is-err'}`}
          role="status"
        >
          {feedback.text}
        </div>
      )}

      <section className="notify-card">
        <div className="notify-card-header">
          <h3 className="notify-card-title">{isEn ? 'Runtime Status' : '运行状态'}</h3>
          <div className="notify-status-row">
            <span className={`notify-pill ${status.activeOnThisHost ? 'is-ok' : 'is-warn'}`}>
              {status.workspaceRole === 'hub'
                ? isEn
                  ? 'Hub Active'
                  : 'Hub 中心运行中'
                : isEn
                  ? 'Paired Node (Standby)'
                  : '已配对 Node（由 Hub 统一推送）'}
            </span>
            <span className="notify-pill">
              {isEn ? 'Sent' : '已推送'} {status.recentDeliveries.sent}
            </span>
            <span className="notify-pill">
              {isEn ? 'Silenced in-view' : '在看静默'} {status.recentDeliveries.suppressed}
            </span>
          </div>
        </div>
        <p className="notify-card-desc">
          {isEn
            ? 'Active tabs automatically silence outbound alerts for the session you are currently viewing.'
            : '当前正在聚焦查看的会话会自动静默外发通知（不影响待介入列表），切走后也不会事后补推。'}
        </p>
      </section>

      <section className="notify-card">
        <div className="notify-card-header">
          <h3 className="notify-card-title">{isEn ? 'Event Rules' : '防打扰触发规则'}</h3>
          <label className="notify-actions" style={{ fontSize: 13 }}>
            <input
              type="checkbox"
              checked={prefs.enabled}
              disabled={busy}
              onChange={(e) => void savePrefs({ enabled: e.target.checked })}
            />
            <span>{isEn ? 'Enable notifications' : '启用主动推送'}</span>
          </label>
        </div>
        <div className="notify-toggle-list">
          {(
            [
              [
                'approval',
                isEn ? 'Native Approvals' : '原生审批',
                isEn ? 'When a session waits for approval' : '会话等待审批且可操作时触发',
              ],
              [
                'question',
                isEn ? 'Pending Questions' : '原生多选题',
                isEn ? 'When unanswered questions appear' : '出现未回答多选题时触发',
              ],
              [
                'escalation',
                isEn ? 'Matter Escalations' : '事项升级拍板',
                isEn ? 'When a delegation needs human input' : 'Matters 升级待人工拍板时触发',
              ],
              [
                'long_turn',
                isEn ? 'Long-running Turns' : '长耗时任务终态',
                isEn
                  ? 'Completed or failed turns above threshold'
                  : '完成或失败且超过阈值时长时触发',
              ],
            ] as const
          ).map(([key, label, sub]) => (
            <label key={key} className="notify-toggle">
              <input
                type="checkbox"
                checked={prefs.categories[key]}
                disabled={busy || !prefs.enabled}
                onChange={(e) => void savePrefs({ categories: { [key]: e.target.checked } })}
              />
              <span className="notify-toggle-label">
                <span>{label}</span>
                <span className="notify-toggle-sub">{sub}</span>
              </span>
            </label>
          ))}
        </div>
        <div className="notify-actions">
          <label className="notify-field" style={{ maxWidth: 220 }}>
            <span>{isEn ? 'Long turn threshold (seconds)' : '长耗时任务阈值（秒，严格大于）'}</span>
            <input
              type="number"
              className="notify-input"
              min={10}
              max={86400}
              value={thresholdSec}
              onChange={(e) => setThresholdSec(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="notify-btn"
            style={{ marginTop: 18 }}
            disabled={busy}
            onClick={() => {
              const sec = Number(thresholdSec);
              if (Number.isFinite(sec) && sec >= 10) {
                void savePrefs({ longTurnThresholdMs: Math.round(sec * 1000) });
              }
            }}
          >
            {isEn ? 'Save Threshold' : '保存阈值'}
          </button>
        </div>
      </section>

      <section className="notify-card">
        <div className="notify-card-header">
          <h3 className="notify-card-title">PWA Web Push</h3>
          <div className="notify-actions">
            <label className="notify-actions" style={{ fontSize: 12 }}>
              <input
                type="checkbox"
                checked={prefs.channels.webPush}
                disabled={busy}
                onChange={(e) => void savePrefs({ channels: { webPush: e.target.checked } })}
              />
              <span>{isEn ? 'Channel enabled' : '启用此通道'}</span>
            </label>
          </div>
        </div>
        <p className="notify-card-desc">
          {isEn
            ? 'Direct browser push via VAPID with minimal sanitized payload (category, short title, session ID only).'
            : '基于标准 Web Push + VAPID，仅推送脱敏类别与简短标题，点击通知直达原会话（iOS 需先添加到主屏幕）。'}
        </p>
        <div className="notify-actions">
          <button
            type="button"
            className={`notify-btn ${currentBrowserSub ? 'is-danger' : 'is-primary'}`}
            disabled={busy || !pushSupported}
            onClick={() => void handleToggleBrowserPush()}
          >
            {!pushSupported
              ? isEn
                ? 'Browser Push Unsupported'
                : '当前浏览器不支持 Web Push'
              : currentBrowserSub
                ? isEn
                  ? 'Disable on This Browser'
                  : '关闭当前浏览器推送'
                : isEn
                  ? 'Enable on This Browser'
                  : '开启当前浏览器推送'}
          </button>
          <button
            type="button"
            className="notify-btn"
            disabled={busy || status.webPush.activeSubscriptions === 0}
            onClick={() => void handleSendTest('web-push')}
          >
            {isEn ? 'Send Test Push' : '发送测试推送'}
          </button>
        </div>
        {subs.length > 0 && (
          <div className="notify-sub-list">
            {subs.map((sub) => (
              <div key={sub.id} className="notify-sub-item">
                <div className="notify-sub-meta">
                  <span className="notify-sub-endpoint">{sub.endpointPreview}</span>
                  <span className="notify-toggle-sub">
                    {sub.active ? (isEn ? 'Active' : '有效') : isEn ? 'Inactive' : '已失效'}
                    {sub.endpointFingerprint === browserSubFingerprint
                      ? isEn
                        ? ' · This browser'
                        : ' · 当前浏览器'
                      : ''}
                    {sub.lastError ? ` · ${sub.lastError}` : ''}
                  </span>
                </div>
                <button
                  type="button"
                  className="notify-btn"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await host.request(
                        '/api/notify/subscriptions/' + encodeURIComponent(sub.id),
                        {
                          method: 'DELETE',
                        },
                      );
                      await loadAll();
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {isEn ? 'Remove' : '移除'}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="notify-card">
        <div className="notify-card-header">
          <h3 className="notify-card-title">
            {isEn ? 'Feishu Long Connection' : '飞书长连接与交互卡片'}
          </h3>
          <div className="notify-status-row">
            <span
              className={`notify-pill ${
                feishuApp?.connected
                  ? 'is-ok'
                  : feishuApp?.configured && feishuApp?.lastError
                    ? 'is-danger'
                    : 'is-warn'
              }`}
            >
              {feishuApp?.connected
                ? isEn
                  ? 'WS Connected'
                  : '长连接在线'
                : feishuApp?.configured
                  ? feishuApp?.lastError
                    ? isEn
                      ? 'Connection Failed'
                      : '连接异常'
                    : isEn
                      ? 'Configured (Offline)'
                      : '已配置（未连接）'
                  : isEn
                    ? 'Not Configured'
                    : '未配置应用'}
            </span>
            <label className="notify-actions" style={{ fontSize: 12 }}>
              <input
                type="checkbox"
                checked={prefs.channels.feishu}
                disabled={busy}
                onChange={(e) => void savePrefs({ channels: { feishu: e.target.checked } })}
              />
              <span>{isEn ? 'Channel enabled' : '启用此通道'}</span>
            </label>
          </div>
        </div>

        {feishuApp?.configured && !feishuApp.connected && feishuApp.lastError && (
          <div className="notify-feedback is-err" role="alert">
            {isEn
              ? `Feishu connection error: ${feishuApp.lastError}`
              : `飞书长连接异常：${feishuApp.lastError}`}
          </div>
        )}

        <form
          onSubmit={(e) => void handleSaveFeishuApp(e)}
          className="notify-card"
          style={{ padding: 12 }}
        >
          <div className="notify-field-row">
            <label className="notify-field">
              <span>App ID</span>
              <input
                className="notify-input"
                value={appId}
                onChange={(e) => setAppId(e.target.value)}
                placeholder="cli_xxxxxxxx"
              />
            </label>
            <label className="notify-field">
              <span>
                App Secret{' '}
                {feishuApp?.hasSecret ? (isEn ? '(saved)' : '（已配置，留空保持不变）') : ''}
              </span>
              <input
                type="password"
                className="notify-input"
                value={appSecret}
                onChange={(e) => setAppSecret(e.target.value)}
                placeholder={feishuApp?.hasSecret ? '••••••••' : 'App Secret'}
              />
            </label>
            <label className="notify-field">
              <span>{isEn ? 'Domain' : '服务区域'}</span>
              <select
                className="notify-select"
                value={domain}
                onChange={(e) => setDomain(e.target.value as FeishuDomain)}
              >
                <option value="feishu">Feishu (中国大陆)</option>
                <option value="lark">Lark (国际版)</option>
              </select>
            </label>
          </div>
          <div className="notify-actions">
            <button type="submit" className="notify-btn" disabled={busy}>
              {isEn ? 'Save App Config (Admin)' : '保存应用配置（管理员）'}
            </button>
          </div>
        </form>

        <div className="notify-actions">
          {feishuBinding?.bound ? (
            <>
              <span className="notify-pill is-ok">
                {isEn ? 'Bound' : '已绑定'} · {feishuBinding.openIdMasked}
              </span>
              <button
                type="button"
                className="notify-btn"
                disabled={busy}
                onClick={() => void handleSendTest('feishu')}
              >
                {isEn ? 'Send Test Card' : '发送测试卡片'}
              </button>
              <button
                type="button"
                className="notify-btn is-danger"
                disabled={busy}
                onClick={() => void handleUnbindFeishu()}
              >
                {isEn ? 'Unbind' : '解除绑定'}
              </button>
            </>
          ) : (
            <>
              {feishuBinding?.rebindRequired && (
                <span className="notify-pill is-warn">
                  {isEn
                    ? 'App ID changed — please pair again'
                    : '飞书应用已更换，请重新生成配对码绑定'}
                </span>
              )}
              <button
                type="button"
                className="notify-btn is-primary"
                disabled={busy || !feishuApp?.configured}
                onClick={() => void handleGeneratePairCode()}
              >
                {isEn ? 'Generate Feishu Pair Code' : '生成飞书配对码'}
              </button>
            </>
          )}
          <button
            type="button"
            className="notify-btn"
            disabled={busy}
            onClick={() => void handleRefreshFeishuStatus()}
          >
            {isEn ? 'Refresh Status' : '刷新连接与绑定状态'}
          </button>
        </div>

        {pairCode && !feishuBinding?.bound && (
          <div className="notify-pair-box">
            <div>
              <div className="notify-pair-code">{pairCode.code}</div>
              <div className="notify-toggle-sub">
                {isEn
                  ? 'Send this code directly to your Feishu bot to bind your account.'
                  : '将此一次性配对码私聊发送给飞书机器人即可自动完成绑定。'}
              </div>
            </div>
            <button
              type="button"
              className="notify-btn"
              onClick={() => void navigator.clipboard?.writeText(pairCode.code)}
            >
              {isEn ? 'Copy' : '复制'}
            </button>
          </div>
        )}

        {feishuBinding?.bound && (
          <form
            onSubmit={(e) => void handleSaveDefaultTarget(e)}
            className="notify-card"
            style={{ padding: 12 }}
          >
            <h4 className="notify-card-title" style={{ fontSize: 13 }}>
              {isEn ? 'Default DM Dispatch Target' : '飞书私聊默认派单目标'}
            </h4>
            <div className="notify-field-row">
              <label className="notify-field">
                <span>{isEn ? 'Mode' : '派单模式'}</span>
                <select
                  className="notify-select"
                  value={targetMode}
                  onChange={(e) => setTargetMode(e.target.value as 'session' | 'matter')}
                >
                  <option value="session">{isEn ? 'New Session' : '新建会话'}</option>
                  <option value="matter">{isEn ? 'Default Matter' : '派发至默认事项'}</option>
                </select>
              </label>
              {targetMode === 'matter' && (
                <>
                  <label className="notify-field">
                    <span>{isEn ? 'Matter ID' : '事项 ID'}</span>
                    <input
                      className="notify-input"
                      value={targetMatterId}
                      onChange={(e) => setTargetMatterId(e.target.value)}
                      placeholder="UUID"
                      required
                    />
                  </label>
                  <label className="notify-field">
                    <span>{isEn ? 'Supervisor Session ID (optional)' : '主控会话 ID（可选）'}</span>
                    <input
                      className="notify-input"
                      value={targetSupervisorSessionId}
                      onChange={(e) => setTargetSupervisorSessionId(e.target.value)}
                      placeholder={isEn ? 'Leave blank if agent & cwd set' : '留空则须填引擎与目录'}
                    />
                  </label>
                </>
              )}
              <label className="notify-field">
                <span>{isEn ? 'Device' : '目标设备'}</span>
                {devices.length > 0 ? (
                  <select
                    className="notify-select"
                    value={targetDeviceId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setTargetDeviceId(nextId);
                      const dev = devices.find((d) => d.id === nextId);
                      if (dev?.creationAgents?.[0]) setTargetAgent(dev.creationAgents[0]);
                    }}
                  >
                    {devices.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name} ({d.online ? 'online' : 'offline'})
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="notify-input"
                    value={targetDeviceId}
                    onChange={(e) => setTargetDeviceId(e.target.value)}
                    placeholder="device-id"
                    required={targetMode === 'session'}
                  />
                )}
              </label>
              <label className="notify-field">
                <span>{isEn ? 'Agent' : '引擎'}</span>
                {availableAgents.length > 0 ? (
                  <select
                    className="notify-select"
                    value={targetAgent}
                    onChange={(e) => setTargetAgent(e.target.value)}
                  >
                    {availableAgents.map((a) => (
                      <option key={a} value={a}>
                        {selectedDevice?.creationAgentLabels?.[a] ?? a}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="notify-input"
                    value={targetAgent}
                    onChange={(e) => setTargetAgent(e.target.value)}
                    placeholder="codex / claude / agy"
                    required={targetMode === 'session' || !targetSupervisorSessionId.trim()}
                  />
                )}
              </label>
              <label className="notify-field">
                <span>{isEn ? 'Working Directory' : '工作目录'}</span>
                <input
                  className="notify-input"
                  value={targetCwd}
                  onChange={(e) => setTargetCwd(e.target.value)}
                  placeholder="/path/to/repo"
                  required={targetMode === 'session' || !targetSupervisorSessionId.trim()}
                />
              </label>
              <label className="notify-field">
                <span>Pier MCP</span>
                <select
                  className="notify-select"
                  value={targetMcp}
                  onChange={(e) => setTargetMcp(e.target.value as 'read' | 'read-write')}
                >
                  <option value="read">read</option>
                  <option value="read-write">read-write</option>
                </select>
              </label>
            </div>
            <div className="notify-actions">
              <button type="submit" className="notify-btn is-primary" disabled={busy}>
                {isEn ? 'Save Dispatch Target' : '保存默认派单目标'}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}

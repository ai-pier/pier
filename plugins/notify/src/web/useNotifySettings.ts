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

export function useNotifySettings(host: PierWebPluginHost, isEn: boolean) {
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

  const populateTarget = useCallback((dt: FeishuDispatchTarget) => {
    setTargetMode(dt.mode);
    setTargetDeviceId(dt.deviceId ?? '');
    setTargetAgent(dt.agent ?? '');
    setTargetCwd(dt.cwd ?? '');
    setTargetMatterId(dt.mode === 'matter' ? dt.matterId : '');
    setTargetSupervisorSessionId(dt.mode === 'matter' ? (dt.supervisorSessionId ?? '') : '');
    setTargetMcp(dt.pierMcp ?? 'read');
  }, []);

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
      setSubs(subRes.subscriptions);
      setFeishuApp(feishuRes.app);
      setFeishuBinding(feishuRes.binding);
      setAppId(feishuRes.app.appId ?? '');
      setDomain(feishuRes.app.domain ?? 'feishu');
      setDevices(devRes.devices ?? []);
      const dt = feishuRes.binding.defaultTarget;
      if (dt) {
        populateTarget(dt);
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
  }, [host, pushSupported, populateTarget]);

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
      setStatus(await host.request<NotifyStatusSnapshot>('/api/notify/status'));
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
      const [feishuRes, nextStatus] = await Promise.all([
        host.request<{
          app: FeishuAppConfigPublic;
          binding: FeishuBindingPublic;
        }>('/api/notify/feishu/binding'),
        host.request<NotifyStatusSnapshot>('/api/notify/status'),
      ]);
      const wasBound = Boolean(feishuBinding?.bound);
      setFeishuApp(feishuRes.app);
      setFeishuBinding(feishuRes.binding);
      setStatus(nextStatus);
      if (!wasBound && feishuRes.binding.bound) {
        setPairCode(null);
        const dt = feishuRes.binding.defaultTarget;
        if (dt) {
          populateTarget(dt);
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
      setStatus(await host.request<NotifyStatusSnapshot>('/api/notify/status'));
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

  return {
    loading,
    busy,
    setBusy,
    feedback,
    prefs,
    status,
    subs,
    browserSubFingerprint,
    feishuApp,
    feishuBinding,
    pairCode,
    devices,
    appId,
    setAppId,
    appSecret,
    setAppSecret,
    domain,
    setDomain,
    targetMode,
    setTargetMode,
    targetDeviceId,
    setTargetDeviceId,
    targetAgent,
    setTargetAgent,
    targetCwd,
    setTargetCwd,
    targetMatterId,
    setTargetMatterId,
    targetSupervisorSessionId,
    setTargetSupervisorSessionId,
    targetMcp,
    setTargetMcp,
    pushSupported,
    loadAll,
    savePrefs,
    currentBrowserSub,
    handleToggleBrowserPush,
    handleSendTest,
    handleSaveFeishuApp,
    handleRefreshFeishuStatus,
    handleGeneratePairCode,
    handleUnbindFeishu,
    handleSaveDefaultTarget,
  };
}

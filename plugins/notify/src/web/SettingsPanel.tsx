import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { FeishuConfigCard } from './FeishuConfigCard.tsx';
import { NotifyAssistHeader } from './NotifyAssistHeader.tsx';
import { useNotifySettings } from './useNotifySettings.ts';

export function NotifySettingsPanel({ host, isEn }: { host: PierWebPluginHost; isEn: boolean }) {
  const {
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
  } = useNotifySettings(host, isEn);

  if (loading || !prefs || !status) {
    return (
      <div className="notify-settings" data-testid="notify-settings-panel">
        <div className="notify-card">
          <p className="notify-card-desc">
            {isEn ? 'Loading notification settings…' : '正在加载通知配置…'}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="notify-settings" data-testid="notify-settings-panel">
      <NotifyAssistHeader
        host={host}
        isEn={isEn}
        prefs={prefs}
        status={status}
        feishuApp={feishuApp}
        feishuBinding={feishuBinding}
      />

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
              {isEn ? 'Silenced in Pier' : '在 Pier 前静默'} {status.recentDeliveries.suppressed}
            </span>
          </div>
        </div>
        <p className="notify-card-desc">
          {isEn
            ? 'While any Pier window is visible and focused, outbound notifications are silenced automatically and never back-pushed after you leave.'
            : '只要任意 Pier 页面处于前台聚焦状态，外发通知都会自动静默（不影响待介入列表），离开后也不会事后补推。'}
        </p>
        {status.silentGapWarning && (
          <div
            className="notify-silent-gap-warning"
            data-testid="notify-silent-gap-warning"
            role="status"
          >
            {isEn
              ? status.silentGapWarning.affectedCategories.includes('escalation')
                ? 'Escalation alerts are enabled, but no active outbound channel is configured — alerts cannot reach you while offline.'
                : 'Blocking alerts are enabled, but no active outbound channel is configured — alerts cannot reach you while offline.'
              : status.silentGapWarning.message}
          </div>
        )}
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
                'turn_terminal',
                isEn ? 'Session Final Replies' : '主控与独立会话回复',
                isEn
                  ? 'Coordinator or standalone session final replies and failures'
                  : '主控或独立会话输出最终回复（或失败）时推送',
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
      </section>

      <section className="notify-card">
        <div className="notify-card-header">
          <h3 className="notify-card-title">PWA Web Push</h3>
          <div className="notify-actions">
            <label className="notify-actions notify-inline-check">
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
                        { method: 'DELETE' },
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

      <FeishuConfigCard
        isEn={isEn}
        isAdmin={host.getState?.().principalRole !== 'user'}
        busy={busy}
        prefs={prefs}
        feishuApp={feishuApp}
        feishuBinding={feishuBinding}
        pairCode={pairCode}
        devices={devices}
        appId={appId}
        setAppId={setAppId}
        appSecret={appSecret}
        setAppSecret={setAppSecret}
        domain={domain}
        setDomain={setDomain}
        targetMode={targetMode}
        setTargetMode={setTargetMode}
        targetDeviceId={targetDeviceId}
        setTargetDeviceId={setTargetDeviceId}
        targetAgent={targetAgent}
        setTargetAgent={setTargetAgent}
        targetCwd={targetCwd}
        setTargetCwd={setTargetCwd}
        targetMatterId={targetMatterId}
        setTargetMatterId={setTargetMatterId}
        targetSupervisorSessionId={targetSupervisorSessionId}
        setTargetSupervisorSessionId={setTargetSupervisorSessionId}
        targetMcp={targetMcp}
        setTargetMcp={setTargetMcp}
        savePrefs={savePrefs}
        handleSendTest={handleSendTest}
        handleSaveFeishuApp={handleSaveFeishuApp}
        handleRefreshFeishuStatus={handleRefreshFeishuStatus}
        handleGeneratePairCode={handleGeneratePairCode}
        handleUnbindFeishu={handleUnbindFeishu}
        handleSaveDefaultTarget={handleSaveDefaultTarget}
      />
    </div>
  );
}

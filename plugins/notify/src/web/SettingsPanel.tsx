import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { FeishuDomain } from '../model.ts';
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
              {isEn ? 'Silenced in Pier' : '在 Pier 前静默'} {status.recentDeliveries.suppressed}
            </span>
          </div>
        </div>
        <p className="notify-card-desc">
          {isEn
            ? 'While any Pier window is visible and focused, outbound notifications are silenced automatically and never back-pushed after you leave.'
            : '只要任意 Pier 页面处于前台聚焦状态，外发通知都会自动静默（不影响待介入列表），离开后也不会事后补推。'}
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
              <PierSelect
                className="notify-select"
                ariaLabel={isEn ? 'Domain' : '服务区域'}
                title={isEn ? 'Domain' : '选择服务区域'}
                locale={isEn ? 'en' : 'zh'}
                value={domain}
                options={[
                  { value: 'feishu', label: 'Feishu (中国大陆)' },
                  { value: 'lark', label: 'Lark (国际版)' },
                ]}
                onChange={(next) => setDomain(next as FeishuDomain)}
              />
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
                <PierSelect
                  className="notify-select"
                  ariaLabel={isEn ? 'Mode' : '派单模式'}
                  title={isEn ? 'Mode' : '选择派单模式'}
                  locale={isEn ? 'en' : 'zh'}
                  value={targetMode}
                  options={[
                    { value: 'session', label: isEn ? 'New Session' : '新建会话' },
                    { value: 'matter', label: isEn ? 'Default Matter' : '派发至默认事项' },
                  ]}
                  onChange={(next) => setTargetMode(next as 'session' | 'matter')}
                />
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
                  <PierSelect
                    className="notify-select"
                    ariaLabel={isEn ? 'Device' : '目标设备'}
                    title={isEn ? 'Device' : '选择目标设备'}
                    locale={isEn ? 'en' : 'zh'}
                    value={targetDeviceId}
                    options={devices.map((d) => ({
                      value: d.id,
                      label: `${d.name} (${d.online ? 'online' : 'offline'})`,
                    }))}
                    onChange={(nextId) => {
                      setTargetDeviceId(nextId);
                      const dev = devices.find((d) => d.id === nextId);
                      if (dev?.creationAgents?.[0]) setTargetAgent(dev.creationAgents[0]);
                    }}
                  />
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
                  <PierSelect
                    className="notify-select"
                    ariaLabel={isEn ? 'Agent' : '引擎'}
                    title={isEn ? 'Agent' : '选择引擎'}
                    locale={isEn ? 'en' : 'zh'}
                    value={targetAgent}
                    options={availableAgents.map((a) => ({
                      value: a,
                      label: selectedDevice?.creationAgentLabels?.[a] ?? a,
                    }))}
                    onChange={setTargetAgent}
                  />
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
                <PierSelect
                  className="notify-select"
                  ariaLabel="Pier MCP"
                  title="Pier MCP"
                  locale={isEn ? 'en' : 'zh'}
                  value={targetMcp}
                  options={[
                    { value: 'read', label: 'read' },
                    { value: 'read-write', label: 'read-write' },
                  ]}
                  onChange={(next) => setTargetMcp(next as 'read' | 'read-write')}
                />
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

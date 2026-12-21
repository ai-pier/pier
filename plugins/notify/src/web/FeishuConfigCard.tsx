import { useState, type FormEvent } from 'react';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type {
  FeishuAppConfigPublic,
  FeishuBindingPublic,
  FeishuDomain,
  NotifyPreferences,
} from '../model.ts';

interface WorkspaceDeviceSummary {
  id: string;
  name: string;
  online: boolean;
  creationAgents?: string[];
  creationAgentLabels?: Record<string, string>;
}

export interface FeishuConfigCardProps {
  isEn: boolean;
  isAdmin?: boolean;
  busy: boolean;
  prefs: NotifyPreferences;
  feishuApp: FeishuAppConfigPublic | null;
  feishuBinding: FeishuBindingPublic | null;
  pairCode: { code: string; expiresAt: string } | null;
  devices: readonly WorkspaceDeviceSummary[];
  appId: string;
  setAppId(value: string): void;
  appSecret: string;
  setAppSecret(value: string): void;
  domain: FeishuDomain;
  setDomain(value: FeishuDomain): void;
  targetMode: 'session' | 'matter';
  setTargetMode(value: 'session' | 'matter'): void;
  targetDeviceId: string;
  setTargetDeviceId(value: string): void;
  targetAgent: string;
  setTargetAgent(value: string): void;
  targetCwd: string;
  setTargetCwd(value: string): void;
  targetMatterId: string;
  setTargetMatterId(value: string): void;
  targetSupervisorSessionId: string;
  setTargetSupervisorSessionId(value: string): void;
  targetMcp: 'read' | 'read-write';
  setTargetMcp(value: 'read' | 'read-write'): void;
  savePrefs(patch: Record<string, unknown>): Promise<void>;
  handleSendTest(channel: 'web-push' | 'feishu'): Promise<void>;
  handleSaveFeishuApp(e: FormEvent): Promise<void>;
  handleRefreshFeishuStatus(): Promise<void>;
  handleGeneratePairCode(): Promise<void>;
  handleUnbindFeishu(): Promise<void>;
  handleSaveDefaultTarget(e: FormEvent): Promise<void>;
}

export function FeishuConfigCard({
  isEn,
  isAdmin = true,
  busy,
  prefs,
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
  savePrefs,
  handleSendTest,
  handleSaveFeishuApp,
  handleRefreshFeishuStatus,
  handleGeneratePairCode,
  handleUnbindFeishu,
  handleSaveDefaultTarget,
}: FeishuConfigCardProps) {
  const [appFormOpen, setAppFormOpen] = useState(() => Boolean(feishuApp?.configured));
  const selectedDevice = devices.find((d) => d.id === targetDeviceId);
  const availableAgents = selectedDevice?.creationAgents ?? [];

  return (
    <section className="notify-card" data-testid="notify-feishu-card">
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
          <label className="notify-actions notify-inline-check">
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

      <p className="notify-security-note" data-testid="notify-feishu-security-note">
        {isEn
          ? 'Security note: Feishu App Secret is saved only in a local 0600-permission file on this host and never enters chat context. Always enter secrets and generate pairing codes directly on this local page.'
          : '安全提示：飞书 App Secret 仅保存于本机 0600 权限文件，不进入聊天上下文；请直接在本页填写凭据并亲自生成配对码，切勿贴入聊天框。'}
      </p>

      {feishuApp?.configured && !feishuApp.connected && feishuApp.lastError && (
        <div className="notify-feedback is-err" role="alert">
          {isEn
            ? `Feishu connection error: ${feishuApp.lastError}`
            : `飞书长连接异常：${feishuApp.lastError}`}
        </div>
      )}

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

      {isAdmin && (
        <details
          className="notify-manual-fold"
          data-testid="notify-feishu-manual-fold"
          open={appFormOpen}
          onToggle={(e) => setAppFormOpen(e.currentTarget.open)}
        >
          <summary className="notify-manual-fold-summary">
            <span>
              {isEn
                ? 'Manual Feishu App Credentials (Local 0600 File Only)'
                : '手动填写飞书应用凭据（仅保存于本机 0600 权限文件）'}
            </span>
            <span className="notify-toggle-sub">
              {feishuApp?.configured
                ? isEn
                  ? 'Configured'
                  : '已配置'
                : isEn
                  ? 'Optional'
                  : '按需展开'}
            </span>
          </summary>
          <form onSubmit={(e) => void handleSaveFeishuApp(e)} className="notify-manual-fold-body">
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
        </details>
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
  );
}

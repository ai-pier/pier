import type { UplinkAccessLevel, UplinkPolicy } from '@ai-pier/core';
import { PierSelect, type PierSelectOption } from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

export const UPLINK_ACCESS_OPTIONS: readonly PierSelectOption[] = [
  {
    value: 'read_only_fork',
    label: '只读咨询 Fork（推荐）',
    description: '允许目标中心只读查看与只读 Fork，禁止修改原会话',
  },
  {
    value: 'catalog_only',
    label: '仅目录与状态',
    description: '仅同步会话列表与状态，不暴露消息正文与操作',
  },
  {
    value: 'full',
    label: '完整读写控制',
    description: '允许目标中心完整读写、发送消息与管理会话',
  },
];

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export interface UplinkAddFormProps {
  client: PierClient;
  onAdded(): void;
  onCancel(): void;
  onError(error: unknown): void;
}

export function UplinkAddForm({ client, onAdded, onCancel, onError }: UplinkAddFormProps) {
  const [credentialMode, setCredentialMode] = useState<'code' | 'token' | 'invitation'>('code');
  const [origin, setOrigin] = useState('');
  const [codeOrToken, setCodeOrToken] = useState('');
  const [invitation, setInvitation] = useState('');
  const [pin, setPin] = useState('');
  const [name, setName] = useState('');
  const [consoleUrl, setConsoleUrl] = useState('');
  const [access, setAccess] = useState<UplinkAccessLevel>('read_only_fork');
  const [allowedText, setAllowedText] = useState('');
  const [excludedText, setExcludedText] = useState('');
  const [allowAutoUpdate, setAllowAutoUpdate] = useState(false);
  const [allowPlugins, setAllowPlugins] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const addMutation = useMutation({
    mutationFn: () => {
      const allowedWorkspaces = splitLines(allowedText);
      const excludedWorkspaces = splitLines(excludedText);
      const policy: Partial<UplinkPolicy> = {
        access,
        ...(allowedWorkspaces.length > 0 && { allowedWorkspaces }),
        ...(excludedWorkspaces.length > 0 && { excludedWorkspaces }),
        allowAutoUpdate,
        allowPlugins,
      };
      const base = {
        ...(pin.trim() && { pin: pin.trim() }),
        ...(name.trim() && { name: name.trim() }),
        ...(consoleUrl.trim() && { consoleUrl: consoleUrl.trim() }),
        policy,
      };
      if (credentialMode === 'invitation' || invitation.trim().startsWith('pier://pair')) {
        return client.pairUplink({ ...base, invitation: invitation.trim() });
      }
      if (credentialMode === 'token') {
        return client.pairUplink({ ...base, origin: origin.trim(), token: codeOrToken.trim() });
      }
      return client.pairUplink({ ...base, origin: origin.trim(), code: codeOrToken.trim() });
    },
    onSuccess: () => {
      onError(null);
      onAdded();
    },
    onError: (err) => {
      onError(err);
    },
  });

  const canSubmit =
    credentialMode === 'invitation'
      ? Boolean(invitation.trim())
      : Boolean(origin.trim() && codeOrToken.trim());

  return (
    <form
      className="uplink-form"
      data-testid="uplink-add-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit && !addMutation.isPending) addMutation.mutate();
      }}
    >
      <div className="uplink-mode-tabs" role="tablist" aria-label="配对方式">
        {(
          [
            ['code', '地址 + 配对码'],
            ['token', '地址 + 令牌'],
            ['invitation', 'pier://pair 链接'],
          ] as const
        ).map(([mode, label]) => (
          <button
            key={mode}
            type="button"
            role="tab"
            aria-selected={credentialMode === mode}
            className={`uplink-tab${credentialMode === mode ? ' is-active' : ''}`}
            data-testid={`uplink-mode-${mode}`}
            onClick={() => setCredentialMode(mode)}
          >
            {label}
          </button>
        ))}
      </div>

      {credentialMode === 'invitation' ? (
        <label className="uplink-field">
          <span>配对链接（pier://pair）</span>
          <textarea
            aria-label="上行配对链接"
            data-testid="uplink-invitation-input"
            rows={2}
            placeholder="pier://pair?hub=https://...&id=...#code=..."
            value={invitation}
            onChange={(e) => setInvitation(e.target.value)}
          />
        </label>
      ) : (
        <>
          <label className="uplink-field">
            <span>目标中心地址</span>
            <input
              aria-label="目标中心地址"
              data-testid="uplink-origin-input"
              placeholder="https://hub.example.com"
              value={origin}
              onChange={(e) => setOrigin(e.target.value)}
            />
          </label>
          <label className="uplink-field">
            <span>{credentialMode === 'code' ? '一次性配对码' : '入网授权令牌'}</span>
            <input
              aria-label={credentialMode === 'code' ? '一次性配对码' : '入网授权令牌'}
              data-testid="uplink-credential-input"
              type="password"
              autoComplete="off"
              placeholder={
                credentialMode === 'code' ? '粘贴目标 Hub 签发的配对码' : '粘贴 Bearer 授权令牌'
              }
              value={codeOrToken}
              onChange={(e) => setCodeOrToken(e.target.value)}
            />
          </label>
        </>
      )}

      <label className="uplink-field">
        <span>权限限制档位</span>
        <PierSelect
          ariaLabel="权限限制档位"
          title="选择权限限制档位"
          testId="uplink-access-select"
          locale="zh"
          value={access}
          disabled={addMutation.isPending}
          options={UPLINK_ACCESS_OPTIONS}
          onChange={(next) => setAccess(next as UplinkAccessLevel)}
        />
      </label>

      <button
        type="button"
        className="uplink-toggle-advanced"
        data-testid="uplink-toggle-advanced-btn"
        onClick={() => setShowAdvanced((v) => !v)}
      >
        {showAdvanced ? '隐藏高级限制与目录过滤 ▲' : '展开高级限制与目录过滤 ▼'}
      </button>

      {showAdvanced && (
        <div className="uplink-advanced-grid">
          <label className="uplink-field">
            <span>通道名称（可选）</span>
            <input
              aria-label="通道名称"
              data-testid="uplink-name-input"
              placeholder="如：团队中心 Hub"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="uplink-field">
            <span>控制台地址（可选）</span>
            <input
              aria-label="控制台地址"
              data-testid="uplink-console-url-input"
              placeholder="https://console.example.com"
              value={consoleUrl}
              onChange={(e) => setConsoleUrl(e.target.value)}
            />
          </label>
          <label className="uplink-field">
            <span>证书指纹 Pin（可选）</span>
            <input aria-label="证书指纹 Pin" value={pin} onChange={(e) => setPin(e.target.value)} />
          </label>
          <label className="uplink-field">
            <span>仅允许上报的目录白名单（每行一个绝对路径）</span>
            <textarea
              aria-label="允许工作区白名单"
              data-testid="uplink-allowed-workspaces-input"
              rows={2}
              placeholder="/path/to/allowed-project"
              value={allowedText}
              onChange={(e) => setAllowedText(e.target.value)}
            />
          </label>
          <label className="uplink-field">
            <span>禁止上报的排除目录（每行一个绝对路径）</span>
            <textarea
              aria-label="排除工作区黑名单"
              data-testid="uplink-excluded-workspaces-input"
              rows={2}
              placeholder="/path/to/private-project"
              value={excludedText}
              onChange={(e) => setExcludedText(e.target.value)}
            />
          </label>
          <label className="uplink-checkbox">
            <input
              type="checkbox"
              data-testid="uplink-allow-auto-update"
              checked={allowAutoUpdate}
              onChange={(e) => setAllowAutoUpdate(e.target.checked)}
            />
            <span>允许该中心远程触发自动更新</span>
          </label>
          <label className="uplink-checkbox">
            <input
              type="checkbox"
              data-testid="uplink-allow-plugins"
              checked={allowPlugins}
              onChange={(e) => setAllowPlugins(e.target.checked)}
            />
            <span>允许该中心远程调用本机插件</span>
          </label>
        </div>
      )}

      <div className="uplink-form-actions">
        <button
          type="submit"
          className="uplink-btn uplink-btn-primary"
          data-testid="uplink-submit-add-btn"
          disabled={!canSubmit || addMutation.isPending}
        >
          {addMutation.isPending ? '正在配对连接…' : '确认添加上行上报'}
        </button>
        <button
          type="button"
          className="uplink-btn"
          onClick={onCancel}
          disabled={addMutation.isPending}
        >
          取消
        </button>
      </div>
    </form>
  );
}

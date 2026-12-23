import type { UplinkAccessLevel, UplinkPolicy } from '@ai-pier/core';
import { PierSelect, type PierSelectOption } from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale } from './i18n.tsx';

export function getUplinkAccessOptions(isEn = false): readonly PierSelectOption[] {
  return [
    {
      value: 'read_only_fork',
      label: isEn ? 'Read-Only Fork (Recommended)' : '只读咨询 Fork（推荐）',
      description: isEn
        ? 'Allow read-only inspection and read-only Fork; blocks writes to original sessions'
        : '允许目标中心只读查看与只读 Fork，禁止修改原会话',
    },
    {
      value: 'coordinator_inbox',
      label: isEn ? 'External Coordinator Inbox' : '仅暴露对外应答主控（coordinator_inbox）',
      description: isEn
        ? 'Expose only allowlisted local session(s) for read & send; blocks fork, create, interrupt, plugins, and auto-update'
        : '仅暴露白名单本机会话用于只读与协作投递，默认阻断创建/Fork/中断/插件与自动更新',
    },
    {
      value: 'catalog_only',
      label: isEn ? 'Catalog & Status Only' : '仅目录与状态',
      description: isEn
        ? 'Sync session catalog and status only; blocks reading messages or actions'
        : '仅同步会话列表与状态，不暴露消息正文与操作',
    },
    {
      value: 'full',
      label: isEn ? 'Full Read/Write Control' : '完整读写控制',
      description: isEn
        ? 'Allow full read/write, messaging, and session management from the central Hub'
        : '允许目标中心完整读写、发送消息与管理会话',
    },
  ];
}

export const UPLINK_ACCESS_OPTIONS: readonly PierSelectOption[] = getUplinkAccessOptions(false);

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
  const { locale, isEn, pick } = useLocale();
  const [credentialMode, setCredentialMode] = useState<'code' | 'token' | 'invitation'>('code');
  const [origin, setOrigin] = useState('');
  const [codeOrToken, setCodeOrToken] = useState('');
  const [invitation, setInvitation] = useState('');
  const [pin, setPin] = useState('');
  const [name, setName] = useState('');
  const [consoleUrl, setConsoleUrl] = useState('');
  const [access, setAccess] = useState<UplinkAccessLevel>('read_only_fork');
  const [allowedSessionsText, setAllowedSessionsText] = useState('');
  const [disallowedToolsText, setDisallowedToolsText] = useState('');
  const [allowedText, setAllowedText] = useState('');
  const [excludedText, setExcludedText] = useState('');
  const [allowAutoUpdate, setAllowAutoUpdate] = useState(false);
  const [allowPlugins, setAllowPlugins] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const isInboxMode = access === 'coordinator_inbox';
  const accessOptions = getUplinkAccessOptions(isEn);

  const addMutation = useMutation({
    mutationFn: () => {
      const allowedWorkspaces = splitLines(allowedText);
      const excludedWorkspaces = splitLines(excludedText);
      const allowedSessionIds = splitLines(allowedSessionsText);
      const disallowedTools = splitLines(disallowedToolsText);
      const policy: Partial<UplinkPolicy> = {
        access,
        ...(allowedWorkspaces.length > 0 && { allowedWorkspaces }),
        ...(excludedWorkspaces.length > 0 && { excludedWorkspaces }),
        ...(allowedSessionIds.length > 0 && { allowedSessionIds }),
        ...(disallowedTools.length > 0 && { disallowedTools }),
        allowAutoUpdate: isInboxMode ? false : allowAutoUpdate,
        allowPlugins: isInboxMode ? false : allowPlugins,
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

  const sessionAllowlistFields = (
    <>
      <div className="uplink-field">
        <div className="uplink-field-head">
          <span>
            {pick(
              '对外暴露会话 ID 白名单（每行一个本机会话 ID）',
              'Allowed Local Session IDs (one per line)',
            )}
          </span>
          {allowedSessionsText.trim() && (
            <button
              type="button"
              className="uplink-inline-clear"
              data-testid="uplink-add-clear-sessions"
              onClick={() => setAllowedSessionsText('')}
            >
              {pick('一键清空', 'Clear')}
            </button>
          )}
        </div>
        <textarea
          aria-label={pick('允许暴露的会话 ID 白名单', 'Allowed local session IDs')}
          data-testid="uplink-allowed-sessions-input"
          rows={2}
          placeholder="codex.local-src.your-coordinator-id"
          value={allowedSessionsText}
          onChange={(e) => setAllowedSessionsText(e.target.value)}
        />
        {isInboxMode && !allowedSessionsText.trim() && (
          <small className="uplink-field-hint">
            {pick(
              'coordinator_inbox 为 Fail-Closed：白名单为空时 0 个会话出站，填写对外主控会话 ID 后立即放行。',
              'Fail-closed: 0 sessions are published until at least one local session ID is allowlisted.',
            )}
          </small>
        )}
      </div>
      <label className="uplink-field">
        <span>
          {pick(
            '入站消息默认禁用工具（可选，每行一个工具名）',
            'Default Disallowed Tools on Inbound Send (optional, one per line)',
          )}
        </span>
        <textarea
          aria-label={pick('默认禁用工具列表', 'Default disallowed tools')}
          data-testid="uplink-disallowed-tools-input"
          rows={2}
          placeholder={'Bash\nWrite'}
          value={disallowedToolsText}
          onChange={(e) => setDisallowedToolsText(e.target.value)}
        />
      </label>
    </>
  );

  return (
    <form
      className="uplink-form"
      data-testid="uplink-add-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit && !addMutation.isPending) addMutation.mutate();
      }}
    >
      <div className="uplink-mode-tabs" role="tablist" aria-label={pick('配对方式', 'Pair mode')}>
        {(
          [
            ['code', pick('地址 + 配对码', 'Origin + Code')],
            ['token', pick('地址 + 令牌', 'Origin + Token')],
            ['invitation', pick('pier://pair 链接', 'pier://pair Link')],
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
          <span>{pick('配对链接（pier://pair）', 'Pairing Link (pier://pair)')}</span>
          <textarea
            aria-label={pick('上行配对链接', 'Uplink pairing link')}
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
            <span>{pick('目标中心地址', 'Target Hub Origin')}</span>
            <input
              aria-label={pick('目标中心地址', 'Target Hub Origin')}
              data-testid="uplink-origin-input"
              placeholder="https://hub.example.com"
              value={origin}
              onChange={(e) => setOrigin(e.target.value)}
            />
          </label>
          <label className="uplink-field">
            <span>
              {credentialMode === 'code'
                ? pick('一次性配对码', 'One-time Pair Code')
                : pick('入网授权令牌', 'Enrollment Bearer Token')}
            </span>
            <input
              aria-label={
                credentialMode === 'code'
                  ? pick('一次性配对码', 'One-time Pair Code')
                  : pick('入网授权令牌', 'Enrollment Bearer Token')
              }
              data-testid="uplink-credential-input"
              type="password"
              autoComplete="off"
              placeholder={
                credentialMode === 'code'
                  ? pick('粘贴目标 Hub 签发的配对码', 'Paste pair code issued by target Hub')
                  : pick('粘贴 Bearer 授权令牌', 'Paste Bearer enrollment token')
              }
              value={codeOrToken}
              onChange={(e) => setCodeOrToken(e.target.value)}
            />
          </label>
        </>
      )}

      <label className="uplink-field">
        <span>{pick('权限限制档位', 'Access Ceiling')}</span>
        <PierSelect
          ariaLabel={pick('权限限制档位', 'Access Ceiling')}
          title={pick('选择权限限制档位', 'Select access ceiling')}
          testId="uplink-access-select"
          locale={locale}
          value={access}
          disabled={addMutation.isPending}
          options={accessOptions}
          onChange={(next) => setAccess(next as UplinkAccessLevel)}
        />
      </label>

      {isInboxMode && sessionAllowlistFields}

      <button
        type="button"
        className="uplink-toggle-advanced"
        data-testid="uplink-toggle-advanced-btn"
        onClick={() => setShowAdvanced((v) => !v)}
      >
        {showAdvanced
          ? pick('隐藏高级限制与目录过滤 ▲', 'Hide advanced limits & filters ▲')
          : pick('展开高级限制与目录过滤 ▼', 'Show advanced limits & filters ▼')}
      </button>

      {showAdvanced && (
        <div className="uplink-advanced-grid">
          {!isInboxMode && sessionAllowlistFields}
          <label className="uplink-field">
            <span>{pick('通道名称（可选）', 'Channel Name (optional)')}</span>
            <input
              aria-label={pick('通道名称', 'Channel name')}
              data-testid="uplink-name-input"
              placeholder={pick('如：团队中心 Hub', 'e.g. Team Central Hub')}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="uplink-field">
            <span>{pick('控制台地址（可选）', 'Console URL (optional)')}</span>
            <input
              aria-label={pick('控制台地址', 'Console URL')}
              data-testid="uplink-console-url-input"
              placeholder="https://console.example.com"
              value={consoleUrl}
              onChange={(e) => setConsoleUrl(e.target.value)}
            />
          </label>
          <label className="uplink-field">
            <span>{pick('证书指纹 Pin（可选）', 'TLS Certificate Pin (optional)')}</span>
            <input
              aria-label={pick('证书指纹 Pin', 'TLS Certificate Pin')}
              value={pin}
              onChange={(e) => setPin(e.target.value)}
            />
          </label>
          <label className="uplink-field">
            <span>
              {pick(
                '仅允许上报的目录白名单（每行一个绝对路径）',
                'Allowed Workspaces (one absolute path per line)',
              )}
            </span>
            <textarea
              aria-label={pick('允许工作区白名单', 'Allowed workspaces')}
              data-testid="uplink-allowed-workspaces-input"
              rows={2}
              placeholder="/path/to/allowed-project"
              value={allowedText}
              onChange={(e) => setAllowedText(e.target.value)}
            />
          </label>
          <label className="uplink-field">
            <span>
              {pick(
                '禁止上报的排除目录（每行一个绝对路径）',
                'Excluded Workspaces (one absolute path per line)',
              )}
            </span>
            <textarea
              aria-label={pick('排除工作区黑名单', 'Excluded workspaces')}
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
              disabled={isInboxMode}
              checked={!isInboxMode && allowAutoUpdate}
              onChange={(e) => setAllowAutoUpdate(e.target.checked)}
            />
            <span>
              {pick(
                '允许该中心远程触发自动更新',
                'Allow central Hub to trigger remote auto-update',
              )}
            </span>
          </label>
          <label className="uplink-checkbox">
            <input
              type="checkbox"
              data-testid="uplink-allow-plugins"
              disabled={isInboxMode}
              checked={!isInboxMode && allowPlugins}
              onChange={(e) => setAllowPlugins(e.target.checked)}
            />
            <span>
              {pick('允许该中心远程调用本机插件', 'Allow central Hub to invoke local plugins')}
            </span>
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
          {addMutation.isPending
            ? pick('正在配对连接…', 'Pairing & connecting…')
            : pick('确认添加上行上报', 'Confirm & Add Uplink')}
        </button>
        <button
          type="button"
          className="uplink-btn"
          onClick={onCancel}
          disabled={addMutation.isPending}
        >
          {pick('取消', 'Cancel')}
        </button>
      </div>
    </form>
  );
}

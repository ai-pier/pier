import type {
  DeviceConnectionState,
  HubUplinkSummary,
  UplinkAccessLevel,
  UplinkPolicy,
} from '@ai-pier/core';
import { PierSelect } from '@ai-pier/react';
import type { PierClient } from '@ai-pier/sdk';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useConfirm } from './ConfirmDialog.tsx';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { getUplinkAccessOptions, UplinkAddForm } from './UplinkAddForm.tsx';

function accessLabel(access: UplinkAccessLevel, isEn: boolean): string {
  switch (access) {
    case 'catalog_only':
      return isEn ? 'Catalog Only' : '仅目录与状态';
    case 'read_only_fork':
      return isEn ? 'Read-Only Fork' : '只读咨询 Fork';
    case 'coordinator_inbox':
      return isEn ? 'Coordinator Inbox' : '仅对外应答主控';
    case 'full':
      return isEn ? 'Full Control' : '完整读写控制';
  }
}

function connectionLabel(state: DeviceConnectionState, enabled: boolean, isEn: boolean): string {
  if (!enabled) return isEn ? 'Paused' : '已暂停';
  switch (state) {
    case 'connected':
      return isEn ? 'Connected' : '已连接';
    case 'connecting':
      return isEn ? 'Connecting' : '连接中';
    case 'revoked':
      return isEn ? 'Revoked' : '已被撤销';
    default:
      return isEn ? 'Disconnected' : '已断开';
  }
}

function workspaceSummary(policy: UplinkPolicy, isEn: boolean): string {
  const allowed = policy.allowedWorkspaces?.length ?? 0;
  const excluded = policy.excludedWorkspaces?.length ?? 0;
  if (!allowed && !excluded) return isEn ? 'All local workspaces' : '全部本机工作区';
  const parts: string[] = [];
  if (allowed) parts.push(isEn ? `Allow ${allowed}` : `白名单 ${allowed} 项`);
  if (excluded) parts.push(isEn ? `Exclude ${excluded}` : `排除 ${excluded} 项`);
  return parts.join(' · ');
}

function sessionAllowlistSummary(policy: UplinkPolicy, isEn: boolean): string | null {
  const count = policy.allowedSessionIds?.length ?? 0;
  if (policy.access === 'coordinator_inbox') {
    if (count === 0) {
      return isEn ? 'No allowlisted sessions (0 exposed)' : '未配置白名单会话（0 个出站）';
    }
    return isEn ? `Allowlisted sessions: ${count}` : `白名单会话 ${count} 个`;
  }
  if (count > 0) {
    return isEn ? `Allowlisted sessions: ${count}` : `白名单会话 ${count} 个`;
  }
  return null;
}

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

interface EditDraft {
  id: string;
  name: string;
  access: UplinkAccessLevel;
  allowedSessionsText: string;
  disallowedToolsText: string;
  allowedText: string;
  excludedText: string;
  allowAutoUpdate: boolean;
  allowPlugins: boolean;
}

export function UplinkManagerSection({
  client,
  uplinks,
}: {
  client: PierClient;
  uplinks: readonly HubUplinkSummary[];
}) {
  const { locale, isEn, pick } = useLocale();
  const cache = useQueryClient();
  const confirm = useConfirm();
  const [showAdd, setShowAdd] = useState(false);
  const [addError, setAddError] = useState<unknown>(null);
  const [editing, setEditing] = useState<EditDraft | null>(null);
  const accessOptions = getUplinkAccessOptions(isEn);

  const invalidate = () => {
    void cache.invalidateQueries({ queryKey: ['devices'] });
  };

  const updateMutation = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Parameters<PierClient['updateUplink']>[1] }) =>
      client.updateUplink(id, patch),
    onSuccess: () => {
      setEditing(null);
      invalidate();
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => client.deleteUplink(id),
    onSuccess: invalidate,
  });

  const mutationError = addError || updateMutation.error || deleteMutation.error;

  return (
    <section className="uplinks-section" data-testid="uplinks-section">
      <div className="uplinks-header">
        <div>
          <h3>{pick('中心化上行上报（Multi-Hub Uplink）', 'Central Hub Uplinks (Multi-Hub)')}</h3>
          <p className="uplinks-desc">
            {pick(
              '保留本机个人 Hub 与已配对设备零影响，同时向 0..N 个中心化 Hub 按限制策略上报本机会话。',
              'Keep your local Hub untouched while publishing selected local sessions to 0..N central Hubs under per-channel policies.',
            )}
          </p>
        </div>
        <button
          type="button"
          className="uplink-btn uplink-btn-primary"
          data-testid="uplink-open-add-btn"
          onClick={() => {
            setAddError(null);
            setShowAdd((prev) => !prev);
          }}
        >
          {showAdd ? pick('收起表单', 'Close Form') : pick('添加上行上报', 'Add Uplink')}
        </button>
      </div>

      {mutationError ? (
        <p role="alert" className="problem" data-testid="uplink-error">
          {problem(mutationError)}
        </p>
      ) : null}

      {showAdd && (
        <UplinkAddForm
          client={client}
          onAdded={() => {
            setShowAdd(false);
            invalidate();
          }}
          onCancel={() => {
            setAddError(null);
            setShowAdd(false);
          }}
          onError={setAddError}
        />
      )}

      {uplinks.length === 0 ? (
        <p className="uplinks-empty" data-testid="uplinks-empty">
          {pick('尚未配置中心化上行上报通道。', 'No central Hub uplinks configured yet.')}
        </p>
      ) : (
        <ul className="uplink-list" data-testid="uplink-list">
          {uplinks.map((item) => {
            const isEditing = editing?.id === item.id;
            const statusTone = !item.enabled ? 'paused' : item.connection;
            const sessionSummary = sessionAllowlistSummary(item.policy, isEn);
            const disallowedCount = item.policy.disallowedTools?.length ?? 0;
            const editIsInbox = editing?.access === 'coordinator_inbox';
            return (
              <li key={item.id} className="uplink-item" data-testid={`uplink-item-${item.id}`}>
                <div className="uplink-item-top">
                  <div className="uplink-item-title">
                    <span className={`uplink-dot is-${statusTone}`} aria-hidden="true" />
                    <strong className="uplink-item-name">{item.name || item.origin}</strong>
                    <span className="uplink-badge" data-testid={`uplink-access-badge-${item.id}`}>
                      {accessLabel(item.policy.access, isEn)}
                    </span>
                    <span className="uplink-status-text">
                      {connectionLabel(item.connection, item.enabled, isEn)}
                    </span>
                  </div>
                  <div className="uplink-item-meta">
                    <code>{item.origin}</code>
                    <span>· {workspaceSummary(item.policy, isEn)}</span>
                    {sessionSummary && <span>· {sessionSummary}</span>}
                    {disallowedCount > 0 && (
                      <span>
                        ·{' '}
                        {isEn
                          ? `Disallowed tools: ${disallowedCount}`
                          : `禁用工具 ${disallowedCount} 项`}
                      </span>
                    )}
                    {item.policy.allowAutoUpdate && (
                      <span>· {pick('允许自动更新', 'Auto-update')}</span>
                    )}
                    {item.policy.allowPlugins && <span>· {pick('允许插件', 'Plugins')}</span>}
                  </div>
                  {item.enabled && item.lastError && (
                    <div
                      role="alert"
                      className="uplink-last-error"
                      data-testid={`uplink-last-error-${item.id}`}
                    >
                      <strong>{item.lastError.message}</strong>
                      {item.lastError.hint && <p>{item.lastError.hint}</p>}
                    </div>
                  )}
                </div>

                {isEditing && editing ? (
                  <form
                    className="uplink-edit-form"
                    data-testid={`uplink-edit-form-${item.id}`}
                    onSubmit={(e) => {
                      e.preventDefault();
                      updateMutation.mutate({
                        id: item.id,
                        patch: {
                          name: editing.name.trim() || null,
                          policy: {
                            access: editing.access,
                            allowedSessionIds: splitLines(editing.allowedSessionsText),
                            disallowedTools: splitLines(editing.disallowedToolsText),
                            allowedWorkspaces: splitLines(editing.allowedText),
                            excludedWorkspaces: splitLines(editing.excludedText),
                            allowAutoUpdate: editIsInbox ? false : editing.allowAutoUpdate,
                            allowPlugins: editIsInbox ? false : editing.allowPlugins,
                          },
                        },
                      });
                    }}
                  >
                    <label className="uplink-field">
                      <span>{pick('权限限制档位', 'Access Ceiling')}</span>
                      <PierSelect
                        ariaLabel={pick('编辑权限限制档位', 'Edit access ceiling')}
                        title={pick('选择权限限制档位', 'Select access ceiling')}
                        testId={`uplink-edit-access-${item.id}`}
                        locale={locale}
                        value={editing.access}
                        disabled={updateMutation.isPending}
                        options={accessOptions}
                        onChange={(next) =>
                          setEditing({ ...editing, access: next as UplinkAccessLevel })
                        }
                      />
                    </label>
                    <div className="uplink-field">
                      <div className="uplink-field-head">
                        <span>
                          {pick(
                            '白名单会话 ID（每行一个本机会话 ID）',
                            'Allowed Local Session IDs (one per line)',
                          )}
                        </span>
                        {editing.allowedSessionsText.trim() && (
                          <button
                            type="button"
                            className="uplink-inline-clear"
                            data-testid={`uplink-edit-clear-sessions-${item.id}`}
                            onClick={() => setEditing({ ...editing, allowedSessionsText: '' })}
                          >
                            {pick('一键清空', 'Clear')}
                          </button>
                        )}
                      </div>
                      <textarea
                        rows={2}
                        data-testid={`uplink-edit-allowed-sessions-${item.id}`}
                        placeholder="codex.local-src.your-coordinator-id"
                        value={editing.allowedSessionsText}
                        onChange={(e) =>
                          setEditing({ ...editing, allowedSessionsText: e.target.value })
                        }
                      />
                    </div>
                    <label className="uplink-field">
                      <span>
                        {pick(
                          '默认禁用工具（可选，每行一个工具名）',
                          'Default Disallowed Tools (optional, one per line)',
                        )}
                      </span>
                      <textarea
                        rows={2}
                        data-testid={`uplink-edit-disallowed-tools-${item.id}`}
                        placeholder={'Bash\nWrite'}
                        value={editing.disallowedToolsText}
                        onChange={(e) =>
                          setEditing({ ...editing, disallowedToolsText: e.target.value })
                        }
                      />
                    </label>
                    <label className="uplink-field">
                      <span>
                        {pick(
                          '允许目录白名单（每行一个绝对路径）',
                          'Allowed Workspaces (one absolute path per line)',
                        )}
                      </span>
                      <textarea
                        rows={2}
                        data-testid={`uplink-edit-allowed-${item.id}`}
                        value={editing.allowedText}
                        onChange={(e) => setEditing({ ...editing, allowedText: e.target.value })}
                      />
                    </label>
                    <label className="uplink-field">
                      <span>
                        {pick(
                          '排除目录黑名单（每行一个绝对路径）',
                          'Excluded Workspaces (one absolute path per line)',
                        )}
                      </span>
                      <textarea
                        rows={2}
                        data-testid={`uplink-edit-excluded-${item.id}`}
                        value={editing.excludedText}
                        onChange={(e) => setEditing({ ...editing, excludedText: e.target.value })}
                      />
                    </label>
                    <div className="uplink-checkbox-row">
                      <label className="uplink-checkbox">
                        <input
                          type="checkbox"
                          disabled={editIsInbox}
                          checked={!editIsInbox && editing.allowAutoUpdate}
                          onChange={(e) =>
                            setEditing({ ...editing, allowAutoUpdate: e.target.checked })
                          }
                        />
                        <span>{pick('允许自动更新', 'Allow auto-update')}</span>
                      </label>
                      <label className="uplink-checkbox">
                        <input
                          type="checkbox"
                          disabled={editIsInbox}
                          checked={!editIsInbox && editing.allowPlugins}
                          onChange={(e) =>
                            setEditing({ ...editing, allowPlugins: e.target.checked })
                          }
                        />
                        <span>{pick('允许插件', 'Allow plugins')}</span>
                      </label>
                    </div>
                    <div className="uplink-form-actions">
                      <button
                        type="submit"
                        className="uplink-btn uplink-btn-primary"
                        data-testid={`uplink-edit-save-${item.id}`}
                        disabled={updateMutation.isPending}
                      >
                        {pick('保存限制', 'Save Policy')}
                      </button>
                      <button
                        type="button"
                        className="uplink-btn"
                        onClick={() => setEditing(null)}
                        disabled={updateMutation.isPending}
                      >
                        {pick('取消', 'Cancel')}
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="uplink-item-actions">
                    <button
                      type="button"
                      className="uplink-btn"
                      data-testid={`uplink-toggle-${item.id}`}
                      disabled={updateMutation.isPending}
                      onClick={() =>
                        updateMutation.mutate({ id: item.id, patch: { enabled: !item.enabled } })
                      }
                    >
                      {item.enabled ? pick('暂停', 'Pause') : pick('启用', 'Enable')}
                    </button>
                    <button
                      type="button"
                      className="uplink-btn"
                      data-testid={`uplink-edit-${item.id}`}
                      onClick={() =>
                        setEditing({
                          id: item.id,
                          name: item.name ?? '',
                          access: item.policy.access,
                          allowedSessionsText: (item.policy.allowedSessionIds ?? []).join('\n'),
                          disallowedToolsText: (item.policy.disallowedTools ?? []).join('\n'),
                          allowedText: (item.policy.allowedWorkspaces ?? []).join('\n'),
                          excludedText: (item.policy.excludedWorkspaces ?? []).join('\n'),
                          allowAutoUpdate: Boolean(item.policy.allowAutoUpdate),
                          allowPlugins: Boolean(item.policy.allowPlugins),
                        })
                      }
                    >
                      {pick('编辑限制', 'Edit Policy')}
                    </button>
                    <button
                      type="button"
                      className="uplink-btn uplink-btn-danger"
                      data-testid={`uplink-delete-${item.id}`}
                      disabled={deleteMutation.isPending}
                      onClick={async () => {
                        const ok = await confirm({
                          title: isEn
                            ? `Remove uplink "${item.name || item.origin}"?`
                            : `移除上行通道「${item.name || item.origin}」？`,
                          description: pick(
                            '移除后将立即断开与该中心化 Hub 的上行连接，不影响本机个人 Hub 及其他通道。',
                            'This immediately disconnects the uplink without affecting your local Hub or other channels.',
                          ),
                          confirmLabel: pick('确认移除', 'Remove'),
                          cancelLabel: pick('取消', 'Cancel'),
                          tone: 'danger',
                          testId: 'uplink-delete-confirm-dialog',
                        });
                        if (ok) deleteMutation.mutate(item.id);
                      }}
                    >
                      {pick('删除', 'Remove')}
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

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
import { UPLINK_ACCESS_OPTIONS, UplinkAddForm } from './UplinkAddForm.tsx';

function accessLabel(access: UplinkAccessLevel): string {
  switch (access) {
    case 'catalog_only':
      return '仅目录与状态';
    case 'read_only_fork':
      return '只读咨询 Fork';
    case 'full':
      return '完整读写控制';
  }
}

function connectionLabel(state: DeviceConnectionState, enabled: boolean): string {
  if (!enabled) return '已暂停';
  switch (state) {
    case 'connected':
      return '已连接';
    case 'connecting':
      return '连接中';
    case 'revoked':
      return '已被撤销';
    default:
      return '已断开';
  }
}

function workspaceSummary(policy: UplinkPolicy): string {
  const allowed = policy.allowedWorkspaces?.length ?? 0;
  const excluded = policy.excludedWorkspaces?.length ?? 0;
  if (!allowed && !excluded) return '全部本机工作区';
  const parts: string[] = [];
  if (allowed) parts.push(`白名单 ${allowed} 项`);
  if (excluded) parts.push(`排除 ${excluded} 项`);
  return parts.join(' · ');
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
  const cache = useQueryClient();
  const confirm = useConfirm();
  const [showAdd, setShowAdd] = useState(false);
  const [addError, setAddError] = useState<unknown>(null);
  const [editing, setEditing] = useState<EditDraft | null>(null);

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
          <h3>中心化上行上报（Multi-Hub Uplink）</h3>
          <p className="uplinks-desc">
            保留本机个人 Hub 与已配对设备零影响，同时向 0..N 个中心化 Hub 按限制策略上报本机会话。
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
          {showAdd ? '收起表单' : '添加上行上报'}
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
          尚未配置中心化上行上报通道。
        </p>
      ) : (
        <ul className="uplink-list" data-testid="uplink-list">
          {uplinks.map((item) => {
            const isEditing = editing?.id === item.id;
            const statusTone = !item.enabled ? 'paused' : item.connection;
            return (
              <li key={item.id} className="uplink-item" data-testid={`uplink-item-${item.id}`}>
                <div className="uplink-item-top">
                  <div className="uplink-item-title">
                    <span className={`uplink-dot is-${statusTone}`} aria-hidden="true" />
                    <strong className="uplink-item-name">{item.name || item.origin}</strong>
                    <span className="uplink-badge" data-testid={`uplink-access-badge-${item.id}`}>
                      {accessLabel(item.policy.access)}
                    </span>
                    <span className="uplink-status-text">
                      {connectionLabel(item.connection, item.enabled)}
                    </span>
                  </div>
                  <div className="uplink-item-meta">
                    <code>{item.origin}</code>
                    <span>· {workspaceSummary(item.policy)}</span>
                    {item.policy.allowAutoUpdate && <span>· 允许自动更新</span>}
                    {item.policy.allowPlugins && <span>· 允许插件</span>}
                  </div>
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
                            allowedWorkspaces: splitLines(editing.allowedText),
                            excludedWorkspaces: splitLines(editing.excludedText),
                            allowAutoUpdate: editing.allowAutoUpdate,
                            allowPlugins: editing.allowPlugins,
                          },
                        },
                      });
                    }}
                  >
                    <label className="uplink-field">
                      <span>权限限制档位</span>
                      <PierSelect
                        ariaLabel="编辑权限限制档位"
                        title="选择权限限制档位"
                        testId={`uplink-edit-access-${item.id}`}
                        locale="zh"
                        value={editing.access}
                        disabled={updateMutation.isPending}
                        options={UPLINK_ACCESS_OPTIONS}
                        onChange={(next) =>
                          setEditing({ ...editing, access: next as UplinkAccessLevel })
                        }
                      />
                    </label>
                    <label className="uplink-field">
                      <span>允许目录白名单（每行一个绝对路径）</span>
                      <textarea
                        rows={2}
                        data-testid={`uplink-edit-allowed-${item.id}`}
                        value={editing.allowedText}
                        onChange={(e) => setEditing({ ...editing, allowedText: e.target.value })}
                      />
                    </label>
                    <label className="uplink-field">
                      <span>排除目录黑名单（每行一个绝对路径）</span>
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
                          checked={editing.allowAutoUpdate}
                          onChange={(e) =>
                            setEditing({ ...editing, allowAutoUpdate: e.target.checked })
                          }
                        />
                        <span>允许自动更新</span>
                      </label>
                      <label className="uplink-checkbox">
                        <input
                          type="checkbox"
                          checked={editing.allowPlugins}
                          onChange={(e) =>
                            setEditing({ ...editing, allowPlugins: e.target.checked })
                          }
                        />
                        <span>允许插件</span>
                      </label>
                    </div>
                    <div className="uplink-form-actions">
                      <button
                        type="submit"
                        className="uplink-btn uplink-btn-primary"
                        data-testid={`uplink-edit-save-${item.id}`}
                        disabled={updateMutation.isPending}
                      >
                        保存限制
                      </button>
                      <button
                        type="button"
                        className="uplink-btn"
                        onClick={() => setEditing(null)}
                        disabled={updateMutation.isPending}
                      >
                        取消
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
                      {item.enabled ? '暂停' : '启用'}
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
                          allowedText: (item.policy.allowedWorkspaces ?? []).join('\n'),
                          excludedText: (item.policy.excludedWorkspaces ?? []).join('\n'),
                          allowAutoUpdate: Boolean(item.policy.allowAutoUpdate),
                          allowPlugins: Boolean(item.policy.allowPlugins),
                        })
                      }
                    >
                      编辑限制
                    </button>
                    <button
                      type="button"
                      className="uplink-btn uplink-btn-danger"
                      data-testid={`uplink-delete-${item.id}`}
                      disabled={deleteMutation.isPending}
                      onClick={async () => {
                        const ok = await confirm({
                          title: `移除上行通道「${item.name || item.origin}」？`,
                          description:
                            '移除后将立即断开与该中心化 Hub 的上行连接，不影响本机个人 Hub 及其他通道。',
                          confirmLabel: '确认移除',
                          cancelLabel: '取消',
                          tone: 'danger',
                          testId: 'uplink-delete-confirm-dialog',
                        });
                        if (ok) deleteMutation.mutate(item.id);
                      }}
                    >
                      删除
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

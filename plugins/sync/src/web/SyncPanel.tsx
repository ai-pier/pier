import { useCallback, useEffect, useState } from 'react';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type {
  GitBackupConfig,
  McpPayload,
  MemoryPayload,
  RulePayload,
  SkillFile,
  SkillPayload,
  SyncAsset,
  SyncAssetKind,
  SyncConflict,
  SyncConflictResolution,
  SyncDeviceOs,
  SyncPlan,
  SyncSnapshot,
} from '../model.ts';
import {
  emptyMcpFormState,
  mcpFormStateToPayload,
  mcpPayloadToFormState,
  type McpFormState,
} from './mcp-form.ts';

type TabKey = 'assets' | 'devices' | 'plan' | 'conflicts' | 'snapshots' | 'backup';

interface SyncDeviceRow {
  id: string;
  name: string;
  role: 'center' | 'node';
  online: boolean;
  os?: string;
  deviceTags: string[];
  lastScanAt?: string;
  lastSyncAt?: string;
  lastStatus?: string;
  lastError?: string;
  targetsCount?: number;
}

interface SyncStatusSummary {
  active: boolean;
  role: 'hub' | 'node';
  hubId?: string;
  canManageBackup?: boolean;
  assetsCount: number;
  openConflictsCount: number;
}

function formatError(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

export function SyncPanel({ host, isEn }: { host: PierWebPluginHost; isEn: boolean }) {
  const t = (zh: string, en: string) => (isEn ? en : zh);
  const [tab, setTab] = useState<TabKey>('assets');
  const [status, setStatus] = useState<SyncStatusSummary | null>(null);
  const [assets, setAssets] = useState<SyncAsset[]>([]);
  const [devices, setDevices] = useState<SyncDeviceRow[]>([]);
  const [conflicts, setConflicts] = useState<SyncConflict[]>([]);
  const [snapshots, setSnapshots] = useState<SyncSnapshot[]>([]);
  const [backup, setBackup] = useState<GitBackupConfig | null>(null);
  const [activePlan, setActivePlan] = useState<SyncPlan | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Asset editor state
  const [kindFilter, setKindFilter] = useState<SyncAssetKind | 'all'>('all');
  const [editingRevision, setEditingRevision] = useState<number | undefined>(undefined);
  const [editingExtraSkillFiles, setEditingExtraSkillFiles] = useState<SkillFile[]>([]);
  const [newKind, setNewKind] = useState<SyncAssetKind>('rule');
  const [newKey, setNewKey] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newScopeOs, setNewScopeOs] = useState('');
  const [newScopeTags, setNewScopeTags] = useState('');
  const [newScopeRuntimes, setNewScopeRuntimes] = useState('');
  const [mcpForm, setMcpForm] = useState<McpFormState>(emptyMcpFormState);

  // Backup form state
  const [backupEnabled, setBackupEnabled] = useState(false);
  const [backupRemote, setBackupRemote] = useState('');
  const [backupBranch, setBackupBranch] = useState('main');
  const [backupAuto, setBackupAuto] = useState(false);

  const resetEditor = () => {
    setEditingRevision(undefined);
    setEditingExtraSkillFiles([]);
    setNewKey('');
    setNewTitle('');
    setNewContent('');
    setNewScopeOs('');
    setNewScopeTags('');
    setNewScopeRuntimes('');
    setMcpForm(emptyMcpFormState());
  };

  const loadAssetForEdit = (asset: SyncAsset) => {
    setEditingRevision(asset.revision);
    setNewKind(asset.kind);
    setNewKey(asset.key);
    setNewTitle(asset.title);
    setNewScopeOs(asset.scope.os?.join(',') ?? '');
    setNewScopeTags(asset.scope.deviceTags?.join(',') ?? '');
    setNewScopeRuntimes(asset.scope.runtimeIds?.join(',') ?? '');
    if (asset.kind === 'memory' || asset.kind === 'rule') {
      setEditingExtraSkillFiles([]);
      setNewContent((asset.payload as MemoryPayload | RulePayload).content);
    } else if (asset.kind === 'skill') {
      const sp = asset.payload as SkillPayload;
      const skillMd = sp.files.find((f) => f.path === 'SKILL.md');
      setNewContent(skillMd?.content ?? '');
      setEditingExtraSkillFiles(sp.files.filter((f) => f.path !== 'SKILL.md'));
    } else {
      setEditingExtraSkillFiles([]);
      setMcpForm(mcpPayloadToFormState(asset.payload as McpPayload));
    }
    setNotice(
      t(
        `正在编辑 ${asset.kind}/${asset.key}（rev ${asset.revision}），未修改的附属文件与作用范围将自动保留。`,
        `Editing ${asset.kind}/${asset.key} (rev ${asset.revision}); extra files and scope preserved.`,
      ),
    );
  };

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const st = await host.request<SyncStatusSummary>('/api/sync/status');
      setStatus(st);
      if (!st.active) {
        setLoading(false);
        return;
      }
      const [assetsRes, devicesRes, conflictsRes, snapshotsRes] = await Promise.all([
        host.request<{ assets: SyncAsset[] }>('/api/sync/assets'),
        host.request<{ devices: SyncDeviceRow[] }>('/api/sync/devices'),
        host.request<{ conflicts: SyncConflict[] }>('/api/sync/conflicts'),
        host.request<{ snapshots: SyncSnapshot[] }>('/api/sync/snapshots'),
      ]);
      setAssets(assetsRes.assets);
      setDevices(devicesRes.devices);
      setConflicts(conflictsRes.conflicts);
      setSnapshots(snapshotsRes.snapshots);
      if (st.canManageBackup) {
        const backupRes = await host.request<{ backup: GitBackupConfig }>('/api/sync/backup');
        setBackup(backupRes.backup);
        setBackupEnabled(backupRes.backup.enabled);
        setBackupRemote(backupRes.backup.remoteUrl);
        setBackupBranch(backupRes.backup.branch || 'main');
        setBackupAuto(backupRes.backup.autoBackup);
      } else {
        setBackup(null);
      }
    } catch (err) {
      setError(formatError(err));
    } finally {
      setLoading(false);
    }
  }, [host]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSaveAsset = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const trimmedKey = newKey.trim();
      const existing = assets.find((a) => a.kind === newKind && a.key === trimmedKey);
      if (existing && editingRevision === undefined) {
        throw new Error(
          t(
            `资产 ${newKind}/${trimmedKey} 已存在，请先点击列表中的「编辑」载入完整内容与作用范围，避免意外覆盖附属文件。`,
            `Asset ${newKind}/${trimmedKey} already exists. Click "Edit" in the list first to preserve extra files and scope.`,
          ),
        );
      }
      const scope = {
        ...(newScopeOs.trim()
          ? {
              os: newScopeOs
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean) as SyncDeviceOs[],
            }
          : {}),
        ...(newScopeTags.trim()
          ? {
              deviceTags: newScopeTags
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            }
          : {}),
        ...(newScopeRuntimes.trim()
          ? {
              runtimeIds: newScopeRuntimes
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean),
            }
          : {}),
      };

      let payload: unknown;
      if (newKind === 'memory' || newKind === 'rule') {
        payload = { ...(newTitle.trim() ? { title: newTitle.trim() } : {}), content: newContent };
      } else if (newKind === 'skill') {
        payload = {
          ...(newTitle.trim() ? { description: newTitle.trim() } : {}),
          files: [{ path: 'SKILL.md', content: newContent }, ...editingExtraSkillFiles],
        };
      } else {
        payload = mcpFormStateToPayload(mcpForm);
      }

      await host.request('/api/sync/assets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: newKind,
          key: trimmedKey,
          title: newTitle.trim() || trimmedKey,
          payload,
          scope,
          expectedRevision: editingRevision ?? 0,
        }),
      });
      resetEditor();
      setNotice(t('已保存标准同步资产。', 'Canonical sync asset saved.'));
      await loadAll();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteAsset = async (asset: SyncAsset) => {
    setBusy(true);
    setError(null);
    try {
      await host.request(
        `/api/sync/assets/${encodeURIComponent(asset.kind)}/${encodeURIComponent(asset.key)}`,
        { method: 'DELETE' },
      );
      setNotice(
        t(`已标记删除 ${asset.kind}/${asset.key}。`, `Deleted ${asset.kind}/${asset.key}.`),
      );
      await loadAll();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreatePlan = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await host.request<{ plan: SyncPlan }>('/api/sync/plans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      setActivePlan(res.plan);
      setTab('plan');
      setNotice(
        t(
          `Dry-run 计划已生成（共 ${res.plan.summary.total} 项变更/检查）。`,
          `Dry-run plan ready (${res.plan.summary.total} items).`,
        ),
      );
      await loadAll();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApplyPlan = async (planId: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await host.request<{
        plan: SyncPlan;
        snapshots: SyncSnapshot[];
        conflicts: SyncConflict[];
      }>(`/api/sync/plans/${encodeURIComponent(planId)}/apply`, { method: 'POST' });
      setActivePlan(res.plan);
      setNotice(
        t(
          `已应用同步计划：生成 ${res.snapshots.length} 个快照，${res.conflicts.length} 个冲突。`,
          `Plan applied: ${res.snapshots.length} snapshots, ${res.conflicts.length} conflicts.`,
        ),
      );
      await loadAll();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResolveConflict = async (id: string, resolution: SyncConflictResolution) => {
    setBusy(true);
    setError(null);
    try {
      await host.request(`/api/sync/conflicts/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution }),
      });
      setNotice(t('冲突已处理，可重新生成同步计划完成收敛。', 'Conflict resolved.'));
      await loadAll();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async (snapshotId: string) => {
    setBusy(true);
    setError(null);
    try {
      await host.request(`/api/sync/snapshots/${encodeURIComponent(snapshotId)}/rollback`, {
        method: 'POST',
      });
      setNotice(t('已无损回滚受管配置内容。', 'Managed config rolled back losslessly.'));
      await loadAll();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveBackup = async (runAfter: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await host.request('/api/sync/backup', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: backupEnabled,
          remoteUrl: backupRemote,
          branch: backupBranch,
          autoBackup: backupAuto,
        }),
      });
      if (runAfter) {
        const res = await host.request<{
          result: { status: string; commit?: string; error?: string };
        }>('/api/sync/backup/run', { method: 'POST' });
        if (res.result.status === 'failed') {
          setError(res.result.error ?? t('Git 备份失败。', 'Git backup failed.'));
        } else {
          setNotice(
            t(
              `Git 单向备份完成（${res.result.status}${res.result.commit ? ' · ' + res.result.commit.slice(0, 7) : ''}）。`,
              `Git backup finished (${res.result.status}).`,
            ),
          );
        }
      } else {
        setNotice(t('已保存私有 Git 备份设置。', 'Git backup settings saved.'));
      }
      await loadAll();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return <div className="sync-panel">{t('正在加载跨设备同步状态…', 'Loading sync status…')}</div>;
  }

  if (status && !status.active) {
    return (
      <div className="sync-panel">
        <div className="sync-banner">
          {t(
            '当前实例以配对节点（Node）身份运行，仅负责执行来自 Hub 的本地配置投影与回滚；请在汇总中心（Hub）管理标准同步资产与计划。',
            'This instance is running as a paired Node. Manage canonical sync assets and plans on your Hub.',
          )}
        </div>
      </div>
    );
  }

  const openConflicts = conflicts.filter((c) => c.status === 'open');
  const filteredAssets =
    kindFilter === 'all' ? assets : assets.filter((a) => a.kind === kindFilter);
  const deviceLabel = (deviceId: string) => {
    const dev = devices.find((d) => d.id === deviceId);
    return dev ? `${dev.name} (${deviceId.slice(0, 8)})` : deviceId.slice(0, 8);
  };

  return (
    <div className="sync-panel">
      <div className="sync-header">
        <div className="sync-badges">
          <span className="sync-badge ok">Hub</span>
          <span className="sync-badge">
            {t(`资产 ${assets.length}`, `Assets ${assets.length}`)}
          </span>
          <span className="sync-badge">
            {t(`设备 ${devices.length}`, `Devices ${devices.length}`)}
          </span>
          {openConflicts.length > 0 && (
            <span className="sync-badge warn">
              {t(`未解决冲突 ${openConflicts.length}`, `Open conflicts ${openConflicts.length}`)}
            </span>
          )}
        </div>
        <div className="sync-actions">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void handleCreatePlan()}
          >
            {t('生成 Dry-run 同步计划', 'Preview Sync Plan')}
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void loadAll()}>
            {t('刷新', 'Refresh')}
          </button>
        </div>
      </div>

      {error && (
        <div className="sync-banner error" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="sync-banner ok" role="status">
          {notice}
        </div>
      )}

      <div className="sync-tabs" role="tablist">
        {(
          [
            ['assets', t('标准资产', 'Assets')],
            ['devices', t('设备矩阵', 'Devices')],
            ['plan', t('差异计划', 'Dry-run Plan')],
            [
              'conflicts',
              t(`冲突 (${openConflicts.length})`, `Conflicts (${openConflicts.length})`),
            ],
            ['snapshots', t('快照与回滚', 'Snapshots')],
            ...(status?.canManageBackup
              ? ([['backup', t('私有 Git 备份', 'Git Backup')]] as Array<[TabKey, string]>)
              : []),
          ] as Array<[TabKey, string]>
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            className={`sync-tab${tab === k ? ' active' : ''}`}
            onClick={() => setTab(k)}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'assets' && (
        <>
          <form className="sync-card" onSubmit={(e) => void handleSaveAsset(e)}>
            <strong>{t('新增或更新标准同步资产', 'Add or Update Canonical Asset')}</strong>
            <div className="sync-form-grid">
              <label className="sync-field">
                {t('资产类型', 'Kind')}
                <PierSelect
                  ariaLabel={t('资产类型', 'Kind')}
                  title={t('选择资产类型', 'Select asset kind')}
                  value={newKind}
                  disabled={editingRevision !== undefined}
                  options={[
                    { value: 'rule', label: 'rule' },
                    { value: 'memory', label: 'memory' },
                    { value: 'skill', label: 'skill' },
                    { value: 'mcp', label: 'mcp' },
                  ]}
                  onChange={(next) => setNewKind(next as SyncAssetKind)}
                />
              </label>
              <label className="sync-field">
                {t('资产标识 (key)', 'Asset Key')}
                <input
                  required
                  disabled={editingRevision !== undefined}
                  placeholder="coding-style"
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                />
              </label>
              <label className="sync-field">
                {t('标题 / 说明', 'Title / Description')}
                <input
                  placeholder={t('可选标题', 'Optional title')}
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                />
              </label>
            </div>

            {newKind !== 'mcp' ? (
              <label className="sync-field">
                {newKind === 'skill' ? 'SKILL.md' : t('Markdown 正文', 'Markdown Content')}
                <textarea
                  required
                  value={newContent}
                  onChange={(e) => setNewContent(e.target.value)}
                />
              </label>
            ) : (
              <div className="sync-form-grid">
                <label className="sync-field">
                  {t('传输类型', 'Transport')}
                  <PierSelect
                    ariaLabel={t('传输类型', 'Transport')}
                    title={t('选择传输类型', 'Select transport')}
                    value={mcpForm.transport}
                    options={[
                      { value: 'stdio', label: 'stdio' },
                      { value: 'http', label: 'http' },
                      { value: 'sse', label: 'sse' },
                    ]}
                    onChange={(next) =>
                      setMcpForm((prev) => ({
                        ...prev,
                        transport: next as 'stdio' | 'http' | 'sse',
                      }))
                    }
                  />
                </label>
                <label className="sync-field">
                  {mcpForm.transport === 'stdio' ? 'Command' : 'URL'}
                  <input
                    required
                    placeholder={
                      mcpForm.transport === 'stdio'
                        ? '$HOME/.local/bin/my-mcp'
                        : 'https://mcp.example.com'
                    }
                    value={mcpForm.commandOrUrl}
                    onChange={(e) =>
                      setMcpForm((prev) => ({ ...prev, commandOrUrl: e.target.value }))
                    }
                  />
                </label>
                <label className="sync-field">
                  <span>
                    <input
                      type="checkbox"
                      checked={mcpForm.enabled}
                      onChange={(e) =>
                        setMcpForm((prev) => ({ ...prev, enabled: e.target.checked }))
                      }
                    />{' '}
                    {t('启用此 MCP', 'Enabled')}
                  </span>
                </label>
                {mcpForm.transport === 'stdio' ? (
                  <>
                    <label className="sync-field">
                      {t('工作目录 (cwd，可空)', 'Working Dir (cwd, optional)')}
                      <input
                        placeholder="$HOME/workspace"
                        value={mcpForm.cwd}
                        onChange={(e) => setMcpForm((prev) => ({ ...prev, cwd: e.target.value }))}
                      />
                    </label>
                    <label className="sync-field">
                      {t(
                        '参数（每行一项或 JSON 数组，保留空格）',
                        'Args (one per line or JSON array)',
                      )}
                      <textarea
                        placeholder={'--config\n$HOME/my folder/config.json'}
                        value={mcpForm.argsText}
                        onChange={(e) =>
                          setMcpForm((prev) => ({ ...prev, argsText: e.target.value }))
                        }
                      />
                    </label>
                  </>
                ) : (
                  <label className="sync-field">
                    {t('Bearer 环境变量名', 'Bearer Env Var Name')}
                    <input
                      placeholder="MY_API_TOKEN"
                      value={mcpForm.bearerTokenEnvVar}
                      onChange={(e) =>
                        setMcpForm((prev) => ({ ...prev, bearerTokenEnvVar: e.target.value }))
                      }
                    />
                  </label>
                )}
                <label className="sync-field">
                  {mcpForm.transport === 'stdio'
                    ? t(
                        '环境变量 JSON（敏感项必须用 ${ENV_VAR}）',
                        'Env JSON (secrets must use ${ENV_VAR})',
                      )
                    : t(
                        '自定义 Headers JSON（认证头必须用 ${ENV_VAR}）',
                        'Headers JSON (auth must use ${ENV_VAR})',
                      )}
                  <textarea
                    placeholder='{"GITHUB_TOKEN":"${GITHUB_TOKEN}"}'
                    value={mcpForm.envOrHeadersJson}
                    onChange={(e) =>
                      setMcpForm((prev) => ({ ...prev, envOrHeadersJson: e.target.value }))
                    }
                  />
                </label>
              </div>
            )}

            <div className="sync-form-grid">
              <label className="sync-field">
                {t('限定 OS（逗号分隔，可空）', 'OS Scope (optional)')}
                <input
                  placeholder="darwin,linux"
                  value={newScopeOs}
                  onChange={(e) => setNewScopeOs(e.target.value)}
                />
              </label>
              <label className="sync-field">
                {t('限定设备标签（可空）', 'Device Tags (optional)')}
                <input
                  placeholder="work,macbook"
                  value={newScopeTags}
                  onChange={(e) => setNewScopeTags(e.target.value)}
                />
              </label>
              <label className="sync-field">
                {t('限定引擎（可空）', 'Runtimes (optional)')}
                <input
                  placeholder="codex,claude,agy"
                  value={newScopeRuntimes}
                  onChange={(e) => setNewScopeRuntimes(e.target.value)}
                />
              </label>
            </div>

            <div className="sync-actions">
              <button type="submit" className="btn" disabled={busy}>
                {editingRevision !== undefined
                  ? t(`保存更新（rev ${editingRevision}）`, `Save Update (rev ${editingRevision})`)
                  : t('保存到 Hub 标准库', 'Save to Hub')}
              </button>
              {editingRevision !== undefined && (
                <button type="button" className="btn" disabled={busy} onClick={resetEditor}>
                  {t('取消编辑', 'Cancel Edit')}
                </button>
              )}
            </div>
            {editingExtraSkillFiles.length > 0 && (
              <div className="sync-path">
                {t('自动保留附属文件：', 'Preserving extra skill files: ')}
                {editingExtraSkillFiles.map((f) => f.path).join(', ')}
              </div>
            )}
          </form>

          <div className="sync-card">
            <div className="sync-header">
              <strong>{t('已纳管资产列表', 'Managed Assets')}</strong>
              <PierSelect
                variant="compact"
                ariaLabel={t('按资产类型筛选', 'Filter by kind')}
                title={t('按资产类型筛选', 'Filter by kind')}
                value={kindFilter}
                options={[
                  { value: 'all', label: t('全部类型', 'All kinds') },
                  { value: 'memory', label: 'memory' },
                  { value: 'skill', label: 'skill' },
                  { value: 'rule', label: 'rule' },
                  { value: 'mcp', label: 'mcp' },
                ]}
                onChange={(next) => setKindFilter(next as SyncAssetKind | 'all')}
              />
            </div>
            <div className="sync-list">
              {filteredAssets.length === 0 && (
                <div>{t('暂无纳管资产。', 'No managed assets yet.')}</div>
              )}
              {filteredAssets.map((asset) => (
                <div key={asset.id} className="sync-row">
                  <div className="sync-meta">
                    <div className="sync-badges">
                      <span className="sync-badge">{asset.kind}</span>
                      <strong>{asset.key}</strong>
                      <span className="sync-badge">rev {asset.revision}</span>
                    </div>
                    <div className="sync-path">{asset.title}</div>
                  </div>
                  <div className="sync-actions">
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => loadAssetForEdit(asset)}
                    >
                      {t('编辑', 'Edit')}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => void handleDeleteAsset(asset)}
                    >
                      {t('删除', 'Delete')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      {tab === 'devices' && (
        <div className="sync-card">
          <strong>{t('设备同步矩阵', 'Device Sync Matrix')}</strong>
          <div className="sync-list">
            {devices.length === 0 && <div>{t('暂无可见设备。', 'No visible devices.')}</div>}
            {devices.map((dev) => (
              <div key={dev.id} className="sync-row">
                <div className="sync-meta">
                  <div className="sync-badges">
                    <strong>{dev.name}</strong>
                    <span className={`sync-badge ${dev.online ? 'ok' : 'warn'}`}>
                      {dev.online ? t('在线', 'Online') : t('离线', 'Offline')}
                    </span>
                    {dev.os && <span className="sync-badge">{dev.os}</span>}
                    {dev.lastStatus && <span className="sync-badge">{dev.lastStatus}</span>}
                  </div>
                  <div className="sync-path">
                    ID: {dev.id}
                    {dev.deviceTags.length > 0 ? ` · tags: ${dev.deviceTags.join(', ')}` : ''}
                  </div>
                  {dev.lastError && <div className="sync-banner error">{dev.lastError}</div>}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'plan' && (
        <div className="sync-card">
          <div className="sync-header">
            <strong>{t('Dry-run 同步差异预览', 'Dry-run Sync Diff Preview')}</strong>
            {activePlan && activePlan.status === 'pending' && (
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void handleApplyPlan(activePlan.id)}
              >
                {t('确认并应用计划', 'Confirm & Apply Plan')}
              </button>
            )}
          </div>
          {!activePlan ? (
            <div>
              {t(
                '点击上方「生成 Dry-run 同步计划」预览各设备将改动的精确文件与差异。',
                'Click "Preview Sync Plan" above to inspect exact physical file changes before writing.',
              )}
            </div>
          ) : (
            <div className="sync-list">
              <div className="sync-badges">
                <span className="sync-badge">ID: {activePlan.id.slice(0, 8)}</span>
                <span className="sync-badge">{activePlan.status}</span>
                <span className="sync-badge">
                  {t(
                    `下发 ${activePlan.summary.pushToDevice}`,
                    `Push ${activePlan.summary.pushToDevice}`,
                  )}
                </span>
                <span className="sync-badge">
                  {t(
                    `上传 ${activePlan.summary.pullToHub}`,
                    `Pull ${activePlan.summary.pullToHub}`,
                  )}
                </span>
                <span className="sync-badge warn">
                  {t(
                    `冲突 ${activePlan.summary.conflicts}`,
                    `Conflicts ${activePlan.summary.conflicts}`,
                  )}
                </span>
                <span className="sync-badge">
                  {t(`跳过 ${activePlan.summary.skipped}`, `Skip ${activePlan.summary.skipped}`)}
                </span>
              </div>
              {activePlan.devices
                .filter((d) => d.status !== 'ready')
                .map((d) => (
                  <div key={d.deviceId} className="sync-banner error">
                    {d.name ?? d.deviceId.slice(0, 8)} · {d.status}
                    {d.errorMessage ? ` · ${d.errorMessage}` : ''}
                  </div>
                ))}
              {activePlan.items.map((item) => (
                <div key={item.id} className="sync-row">
                  <div className="sync-meta">
                    <div className="sync-badges">
                      <span
                        className={`sync-badge ${
                          item.action === 'conflict' || item.action === 'error' ? 'danger' : 'ok'
                        }`}
                      >
                        {item.action}
                      </span>
                      <strong>
                        {item.kind}/{item.key}
                      </strong>
                      <span className="sync-badge">{deviceLabel(item.deviceId)}</span>
                      <span className="sync-badge">{item.runtimeIds.join('+')}</span>
                    </div>
                    <div className="sync-path">{item.filePath}</div>
                    {item.effectiveFileNote && (
                      <div className="sync-banner">{item.effectiveFileNote}</div>
                    )}
                    {(item.errorMessage || item.reason) && (
                      <div className="sync-path">{item.errorMessage ?? item.reason}</div>
                    )}
                    {(item.beforePreview || item.afterPreview) && (
                      <pre className="sync-diff">
                        {`--- before\n${item.beforePreview || '(empty)'}\n+++ after\n${item.afterPreview || '(empty)'}`}
                      </pre>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'conflicts' && (
        <div className="sync-card">
          <strong>{t('同步冲突队列', 'Sync Conflicts')}</strong>
          <div className="sync-list">
            {conflicts.length === 0 && <div>{t('暂无冲突记录。', 'No conflicts.')}</div>}
            {conflicts.map((conflict) => (
              <div key={conflict.id} className="sync-row">
                <div className="sync-meta">
                  <div className="sync-badges">
                    <span className={`sync-badge ${conflict.status === 'open' ? 'warn' : 'ok'}`}>
                      {conflict.status}
                    </span>
                    <span className="sync-badge">{conflict.reason}</span>
                    <strong>
                      {conflict.kind}/{conflict.key}
                    </strong>
                  </div>
                  <div className="sync-path">{conflict.filePath}</div>
                  {conflict.conflictCopyPath && (
                    <div className="sync-path">
                      {t('冲突副本：', 'Conflict copy: ')}
                      {conflict.conflictCopyPath}
                    </div>
                  )}
                </div>
                {conflict.status === 'open' && (
                  <div className="sync-actions">
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => void handleResolveConflict(conflict.id, 'keep_hub')}
                    >
                      {t('采用 Hub 版', 'Keep Hub')}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => void handleResolveConflict(conflict.id, 'keep_device')}
                    >
                      {t('采用设备版', 'Keep Device')}
                    </button>
                    {conflict.reason === 'unmanaged_collision' && (
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => void handleResolveConflict(conflict.id, 'adopt_device')}
                      >
                        {t('接管本地配置', 'Adopt Local')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'snapshots' && (
        <div className="sync-card">
          <strong>{t('设备写入快照与一键回滚', 'Device Snapshots & Lossless Rollback')}</strong>
          <div className="sync-list">
            {snapshots.length === 0 && <div>{t('暂无写入快照。', 'No snapshots yet.')}</div>}
            {snapshots.map((snap) => (
              <div key={snap.id} className="sync-row">
                <div className="sync-meta">
                  <div className="sync-badges">
                    <span className="sync-badge">{snap.kind}</span>
                    <span className="sync-badge">{deviceLabel(snap.deviceId)}</span>
                    <strong>{snap.summary}</strong>
                    {snap.rolledBackAt && (
                      <span className="sync-badge ok">{t('已回滚', 'Rolled back')}</span>
                    )}
                  </div>
                  <div className="sync-path">
                    {snap.filePath} · plan {snap.planId.slice(0, 8)} · {snap.createdAt}
                  </div>
                </div>
                {!snap.rolledBackAt && (
                  <div className="sync-actions">
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => void handleRollback(snap.id)}
                    >
                      {t('一键无损回滚', 'Rollback')}
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === 'backup' && (
        <div className="sync-card">
          <strong>
            {t('私有 Git 单向备份（仅标准资产，零明文凭据）', 'Private Git One-Way Backup')}
          </strong>
          <div className="sync-form-grid">
            <label className="sync-field">
              <span>
                <input
                  type="checkbox"
                  checked={backupEnabled}
                  onChange={(e) => setBackupEnabled(e.target.checked)}
                />{' '}
                {t('启用单向 Git 备份', 'Enable Git backup')}
              </span>
            </label>
            <label className="sync-field">
              <span>
                <input
                  type="checkbox"
                  checked={backupAuto}
                  onChange={(e) => setBackupAuto(e.target.checked)}
                />{' '}
                {t('应用计划后自动备份', 'Auto backup after apply')}
              </span>
            </label>
            <label className="sync-field">
              {t(
                '私有 Git 远端地址（使用本机 SSH Agent / Credential Helper）',
                'Private Git Remote URL',
              )}
              <input
                placeholder="git@github.com:org/private-pier-sync.git"
                value={backupRemote}
                onChange={(e) => setBackupRemote(e.target.value)}
              />
            </label>
            <label className="sync-field">
              {t('分支名', 'Branch')}
              <input value={backupBranch} onChange={(e) => setBackupBranch(e.target.value)} />
            </label>
          </div>
          {backup?.lastStatus && (
            <div className="sync-path">
              {t('最近备份：', 'Last run: ')}
              {backup.lastStatus}
              {backup.lastCommit ? ` · ${backup.lastCommit.slice(0, 7)}` : ''}
              {backup.lastError ? ` · ${backup.lastError}` : ''}
            </div>
          )}
          <div className="sync-actions">
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void handleSaveBackup(false)}
            >
              {t('保存配置', 'Save')}
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void handleSaveBackup(true)}
            >
              {t('保存并立即备份', 'Save & Run Now')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

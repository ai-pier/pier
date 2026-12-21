import type { FormEvent } from 'react';
import { PierSelect } from '../../../../packages/react/src/primitives/PierSelect.tsx';
import type { SkillFile, SyncAssetKind } from '../model.ts';
import type { McpFormState } from './mcp-form.ts';

export interface SyncAssetEditorProps {
  isEn: boolean;
  busy: boolean;
  editingRevision?: number;
  editingExtraSkillFiles: readonly SkillFile[];
  newKind: SyncAssetKind;
  setNewKind(value: SyncAssetKind): void;
  newKey: string;
  setNewKey(value: string): void;
  newTitle: string;
  setNewTitle(value: string): void;
  newContent: string;
  setNewContent(value: string): void;
  newScopeOs: string;
  setNewScopeOs(value: string): void;
  newScopeTags: string;
  setNewScopeTags(value: string): void;
  newScopeRuntimes: string;
  setNewScopeRuntimes(value: string): void;
  mcpForm: McpFormState;
  setMcpForm(updater: (prev: McpFormState) => McpFormState): void;
  onSubmit(e: FormEvent): void;
  onCollapse(): void;
  onReset(): void;
}

export function SyncAssetEditor({
  isEn,
  busy,
  editingRevision,
  editingExtraSkillFiles,
  newKind,
  setNewKind,
  newKey,
  setNewKey,
  newTitle,
  setNewTitle,
  newContent,
  setNewContent,
  newScopeOs,
  setNewScopeOs,
  newScopeTags,
  setNewScopeTags,
  newScopeRuntimes,
  setNewScopeRuntimes,
  mcpForm,
  setMcpForm,
  onSubmit,
  onCollapse,
  onReset,
}: SyncAssetEditorProps) {
  const t = (zh: string, en: string) => (isEn ? en : zh);

  return (
    <form className="sync-card" data-testid="sync-manual-editor" onSubmit={onSubmit}>
      <div className="sync-header">
        <strong>
          {editingRevision !== undefined
            ? t(
                `编辑标准同步资产（rev ${editingRevision}）`,
                `Edit Canonical Asset (rev ${editingRevision})`,
              )
            : t('手动新增标准同步资产', 'Add Canonical Asset Manually')}
        </strong>
        <button type="button" className="btn" disabled={busy} onClick={onCollapse}>
          {t('收起', 'Hide')}
        </button>
      </div>
      <div className="sync-form-grid">
        <label className="sync-field">
          {t('资产类型', 'Kind')}
          <PierSelect
            ariaLabel={t('资产类型', 'Kind')}
            title={t('选择资产类型', 'Select asset kind')}
            locale={isEn ? 'en' : 'zh'}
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
          <textarea required value={newContent} onChange={(e) => setNewContent(e.target.value)} />
        </label>
      ) : (
        <div className="sync-form-grid">
          <label className="sync-field">
            {t('传输类型', 'Transport')}
            <PierSelect
              ariaLabel={t('传输类型', 'Transport')}
              title={t('选择传输类型', 'Select transport')}
              locale={isEn ? 'en' : 'zh'}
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
              onChange={(e) => setMcpForm((prev) => ({ ...prev, commandOrUrl: e.target.value }))}
            />
          </label>
          <label className="sync-field">
            <span>
              <input
                type="checkbox"
                checked={mcpForm.enabled}
                onChange={(e) => setMcpForm((prev) => ({ ...prev, enabled: e.target.checked }))}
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
                {t('参数（每行一项或 JSON 数组，保留空格）', 'Args (one per line or JSON array)')}
                <textarea
                  placeholder={'--config\n$HOME/my folder/config.json'}
                  value={mcpForm.argsText}
                  onChange={(e) => setMcpForm((prev) => ({ ...prev, argsText: e.target.value }))}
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
        <button
          type="button"
          className="btn"
          data-testid="sync-editor-reset-btn"
          disabled={busy}
          onClick={onReset}
        >
          {t('重置表单', 'Reset form')}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onCollapse}>
          {t('收起', 'Hide')}
        </button>
      </div>
      {editingExtraSkillFiles.length > 0 && (
        <div className="sync-path">
          {t('自动保留附属文件：', 'Preserving extra skill files: ')}
          {editingExtraSkillFiles.map((f) => f.path).join(', ')}
        </div>
      )}
    </form>
  );
}

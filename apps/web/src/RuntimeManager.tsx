import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PierClientError, type PierClient } from '@ai-pier/sdk';
import { problem } from './environment.ts';
import { useLocale } from './i18n.tsx';
import { Icon } from './Icon.tsx';
import type {
  RuntimeManagementEntry as RuntimeEntry,
  RuntimeManagementInventory as Inventory,
} from '../../daemon/src/runtime-catalog.ts';
import { RuntimeRow } from './RuntimeRow.tsx';
import { RestartApplyBanner } from './RestartApplyBanner.tsx';
import './runtime-readiness.css';

export const runtimeQueryKey = ['runtime-management'];

type InventoryResult = { kind: 'ok'; data: Inventory } | { kind: 'unavailable'; status: 403 | 404 };

const NPM_SPEC_CLIENT =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-zA-Z0-9._^~+-]+)?$/;

export function useRuntimeInventory(api: PierClient) {
  return useQuery({
    queryKey: runtimeQueryKey,
    queryFn: async ({ signal }): Promise<InventoryResult> => {
      try {
        const data = await api.requestJson<Inventory>('/api/runtime-management', { signal });
        return { kind: 'ok', data };
      } catch (err) {
        if (err instanceof PierClientError && (err.status === 403 || err.status === 404)) {
          return { kind: 'unavailable', status: err.status };
        }
        throw err;
      }
    },
    retry: false,
  });
}

interface MutationVars {
  id: string;
  path: string;
  body?: object;
}

function isInstalledLike(entry: RuntimeEntry): boolean {
  return entry.installed || (entry.active && !entry.managed) || Boolean(entry.issue);
}

function isValidRegistry(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function RuntimeManager({ api }: { api: PierClient }) {
  const { locale } = useLocale();
  const isZh = locale === 'zh';
  const cache = useQueryClient();
  const inventory = useRuntimeInventory(api);
  const [pendingIds, setPendingIds] = useState<Set<string>>(new Set());
  const [customOpen, setCustomOpen] = useState(false);
  const [spec, setSpec] = useState('');
  const [registry, setRegistry] = useState('');
  const [formError, setFormError] = useState('');

  const change = useMutation({
    mutationKey: runtimeQueryKey,
    mutationFn: ({ path, body }: MutationVars) =>
      api.requestJson<Inventory>('/api/runtime-management/' + path, {
        method: 'POST',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      }),
    onMutate: () => cache.cancelQueries({ queryKey: runtimeQueryKey }),
    onSuccess: (next, vars) => {
      cache.setQueryData<InventoryResult>(runtimeQueryKey, { kind: 'ok', data: next });
      setPendingIds((prev) => new Set(prev).add(vars.id));
    },
  });

  const unavailable = inventory.data?.kind === 'unavailable';
  const visibleRuntimes = useQuery({
    queryKey: ['runtimes-visible'],
    queryFn: ({ signal }) => api.runtimes({ signal }),
    enabled: unavailable,
    retry: false,
  });

  if (inventory.isPending)
    return <div role="status">{isZh ? '正在加载运行时…' : 'Loading runtimes…'}</div>;
  if (inventory.isError) {
    return (
      <div className="problem" role="alert">
        {problem(inventory.error)}
        <div>
          <button type="button" className="btn" onClick={() => void inventory.refetch()}>
            {isZh ? '重试' : 'Retry'}
          </button>
        </div>
      </div>
    );
  }

  if (inventory.data.kind === 'unavailable') {
    if (visibleRuntimes.isPending)
      return <div role="status">{isZh ? '正在加载运行时…' : 'Loading runtimes…'}</div>;
    if (visibleRuntimes.isError) {
      return (
        <div className="problem" role="alert">
          {problem(visibleRuntimes.error)}
          <div>
            <button type="button" className="btn" onClick={() => void visibleRuntimes.refetch()}>
              {isZh ? '重试' : 'Retry'}
            </button>
          </div>
        </div>
      );
    }
    const accessible = visibleRuntimes.data ?? [];
    return (
      <div className="plugin-manager">
        {inventory.data.status === 403 && (
          <div role="status">
            {isZh
              ? '仅工作区管理员可安装或移除运行时，以下为当前可用的运行时。'
              : 'Only workspace administrators can manage runtimes. Available runtimes are listed below.'}
          </div>
        )}
        {inventory.data.status === 404 && (
          <div role="status">
            {isZh
              ? '当前工作区不支持运行时管理。'
              : 'Runtime management is unavailable in this workspace.'}
          </div>
        )}
        <section>
          <h2>{isZh ? '可用运行时' : 'Available runtimes'}</h2>
          <ul>
            {accessible.map((rt) => (
              <li key={rt.id} className="plugin-item" data-testid={'runtime-' + rt.id}>
                <div className="plugin-summary">
                  <Icon name="terminal" size={17} />
                  <div>
                    <div className="plugin-title-row">
                      <strong>{rt.label}</strong>
                      <span className="plugin-badge is-active">{isZh ? '运行中' : 'Running'}</span>
                    </div>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>
    );
  }

  const data = inventory.data.data;
  const installed = data.entries.filter(isInstalledLike);
  const available = data.entries.filter((entry) => !isInstalledLike(entry));
  const remoteIssues = data.remoteIssues ?? [];
  // Soft catalog warnings (missing optional CLI) are rendered on their row only;
  // the global banner stays reserved for real load failures.
  const blockingIssues = (data.issues ?? []).filter((item) => item.severity !== 'warning');
  const busyId = change.isPending ? (change.variables?.id ?? null) : null;

  function install(entry: RuntimeEntry) {
    void change.mutate({
      id: entry.id,
      path: 'install',
      body: { id: entry.id },
    });
  }

  function submitCustom() {
    const specValue = spec.trim();
    const registryValue = registry.trim();
    if (!NPM_SPEC_CLIENT.test(specValue)) {
      setFormError(
        isZh
          ? '请输入合法的 npm 包名，例如 @scope/runtime 或 runtime-pkg@1.2.0。'
          : 'Enter a valid npm package spec, e.g. @scope/runtime or runtime-pkg@1.2.0.',
      );
      return;
    }
    if (registryValue && !isValidRegistry(registryValue)) {
      setFormError(
        isZh ? 'Registry 地址必须是 http(s):// URL。' : 'Registry must be an http(s):// URL.',
      );
      return;
    }
    setFormError('');
    void change.mutate({
      id: 'custom:' + specValue,
      path: 'install',
      body: { package: specValue, ...(registryValue && { registry: registryValue }) },
    });
    setSpec('');
    setRegistry('');
    setCustomOpen(false);
  }

  return (
    <div className="plugin-manager">
      <RestartApplyBanner
        api={api}
        scope="runtime"
        canSelfRestart={data.canSelfRestart === true}
        restartRequired={data.restartRequired}
      />
      <div className="runtime-readiness-notice" role="note" data-testid="runtime-readiness-notice">
        <Icon name="info" size={16} />
        <p>
          {isZh
            ? 'AI Pier 只会自动接入本机已安装且版本兼容的运行时；未安装或存在版本/握手异常的本地工具会被自动跳过。如需使用其他运行时，请先在本机安装或升级对应 CLI / 应用，再点击下方安装或重新安装。'
            : 'AI Pier only auto-connects runtimes whose local CLI/app is installed and compatible; missing tools or version/handshake issues are skipped automatically. To use another runtime, install or upgrade its local CLI / app first, then click Install or Reinstall below.'}
        </p>
      </div>
      {remoteIssues.length > 0 && (
        <section
          className="runtime-remote-issues"
          aria-label={isZh ? '远端设备运行时提醒' : 'Remote device runtime notices'}
          data-testid="runtime-remote-issues"
        >
          <div className="runtime-remote-issues__head">
            <Icon name="alert" size={16} />
            <h2>{isZh ? '远端设备运行时提醒' : 'Remote device runtime notices'}</h2>
          </div>
          <ul className="runtime-remote-issues__list">
            {remoteIssues.map((item, idx) => (
              <li
                key={`${item.deviceId}:${item.agent}:${idx}`}
                className="runtime-remote-issues__item"
              >
                <div className="runtime-remote-issues__item-head">
                  <strong>
                    {item.deviceName} · {item.agent}
                  </strong>
                  {item.code && <code className="runtime-meta">{item.code}</code>}
                </div>
                <span className="runtime-remote-issues__error">{item.error}</span>
              </li>
            ))}
          </ul>
          <p className="runtime-remote-issues__hint">
            {isZh ? (
              <>
                该异常来自远端已配对设备；请在该设备上升级对应的本地 CLI /
                应用，或在不需要时于该设备执行 <code>pier runtime remove &lt;id&gt;</code> 移除。
              </>
            ) : (
              <>
                This issue originates from a paired remote device. Upgrade the corresponding local
                CLI / app on that device, or run <code>pier runtime remove &lt;id&gt;</code> there
                if unused.
              </>
            )}
          </p>
        </section>
      )}
      {blockingIssues.length > 0 && (
        <div className="plugin-issue" role="alert">
          <Icon name="alert" size={15} />
          <div>
            {blockingIssues.map((item, idx) => (
              <div key={idx}>
                <span>{item.error}</span>
                {item.hint && <small>{item.hint}</small>}
              </div>
            ))}
          </div>
        </div>
      )}
      {change.isError && (
        <div className="problem" role="alert">
          {problem(change.error)}
        </div>
      )}

      <section className="runtime-custom">
        <button
          type="button"
          className="btn"
          aria-expanded={customOpen}
          onClick={() => setCustomOpen((open) => !open)}
        >
          <Icon name="plus" size={15} />
          {isZh ? '安装自定义 npm 运行时' : 'Install custom npm runtime'}
        </button>
        {customOpen && (
          <form
            className="runtime-custom-form"
            onSubmit={(event) => {
              event.preventDefault();
              submitCustom();
            }}
          >
            <label>
              <span>{isZh ? 'npm 包名' : 'npm package'}</span>
              <input
                value={spec}
                onChange={(event) => setSpec(event.target.value)}
                placeholder={
                  isZh ? '例如 @ai-pier/runtime-example' : 'e.g. @ai-pier/runtime-example'
                }
                autoComplete="off"
              />
            </label>
            <label>
              <span>{isZh ? 'Registry（可选）' : 'Registry (optional)'}</span>
              <input
                value={registry}
                onChange={(event) => setRegistry(event.target.value)}
                placeholder="https://registry.example.com"
                autoComplete="off"
              />
            </label>
            {formError && (
              <p className="runtime-form-error" role="alert">
                {formError}
              </p>
            )}
            <div className="plugin-actions">
              <button type="submit" className="btn btn-primary" disabled={change.isPending}>
                {isZh ? '安装' : 'Install'}
              </button>
            </div>
          </form>
        )}
      </section>

      <section>
        <h2>{isZh ? '已安装' : 'Installed'}</h2>
        {installed.length ? (
          <ul>
            {installed.map((entry) => (
              <RuntimeRow
                key={entry.id}
                entry={entry}
                busy={busyId === entry.id}
                restartPending={pendingIds.has(entry.id)}
                onInstall={install}
                onReinstall={(item) =>
                  void change.mutate({
                    id: item.id,
                    path: encodeURIComponent(item.id) + '/reinstall',
                  })
                }
                onRemove={(item) =>
                  void change.mutate({ id: item.id, path: encodeURIComponent(item.id) + '/remove' })
                }
              />
            ))}
          </ul>
        ) : (
          <p>{isZh ? '暂无已安装运行时。' : 'No installed runtimes.'}</p>
        )}
      </section>

      <section>
        <h2>{isZh ? '内置可安装' : 'Available built-in'}</h2>
        {available.length ? (
          <ul>
            {available.map((entry) => (
              <RuntimeRow
                key={entry.id}
                entry={entry}
                busy={busyId === entry.id}
                restartPending={false}
                onInstall={install}
                onReinstall={() => undefined}
                onRemove={() => undefined}
              />
            ))}
          </ul>
        ) : (
          <p>{isZh ? '所有内置运行时均已安装。' : 'All built-in runtimes are installed.'}</p>
        )}
      </section>
    </div>
  );
}

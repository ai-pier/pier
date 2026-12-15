import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  nativeProviderId,
  providerIdPattern,
  type ProviderProbeResult,
  type ProviderProfile,
  type ProviderWireApi,
} from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { Icon } from './Icon.tsx';
import { SelectMenu } from './SelectMenu.tsx';
import { problem } from './environment.ts';

const wireApiLabels: Record<ProviderWireApi, string> = {
  'openai-responses': 'OpenAI Responses（Codex CLI）',
  'anthropic-messages': 'Anthropic Messages（Claude Code）',
  'openai-chat': 'OpenAI Chat（需跨协议转换扩展）',
};

const shortWireLabel: Record<ProviderWireApi, string> = {
  'anthropic-messages': 'Anthropic Messages',
  'openai-responses': 'OpenAI Responses',
  'openai-chat': 'OpenAI Chat',
};

function slugifyProviderId(label: string) {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!slug || slug === nativeProviderId || !providerIdPattern.test(slug)) return '';
  return slug;
}

function parsePublicHeadersText(raw: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const idx = trimmed.indexOf(':');
    if (idx <= 0) {
      throw new Error(`自定义请求头格式无效：「${trimmed}」，请使用 Name: Value 格式`);
    }
    const name = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (!name || !value) {
      throw new Error(`自定义请求头格式无效：「${trimmed}」`);
    }
    out[name] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function formatPublicHeadersText(headers?: Readonly<Record<string, string>>) {
  if (!headers) return '';
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

export function ProvidersDialog({ client, close }: { client: PierClient; close(): void }) {
  const cache = useQueryClient();
  const providersQuery = useQuery({
    queryKey: ['providers'],
    queryFn: ({ signal }) => client.providers({ signal }),
    retry: false,
  });

  const [editingId, setEditingId] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [customId, setCustomId] = useState('');
  const [wireApi, setWireApi] = useState<ProviderWireApi>('openai-responses');
  const [baseUrl, setBaseUrl] = useState('');
  const [authMode, setAuthMode] = useState<'env' | 'inline' | 'none'>('env');
  const [apiKeyEnv, setApiKeyEnv] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [headersText, setHeadersText] = useState('');
  const [fallbackModelsText, setFallbackModelsText] = useState('');

  const [draftProbe, setDraftProbe] = useState<ProviderProbeResult | null>(null);
  const [defaultModelMode, setDefaultModelMode] = useState<'auto' | 'upstream' | 'manual'>('auto');
  const [defaultModel, setDefaultModel] = useState('');
  const [formError, setFormError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [probes, setProbes] = useState<Record<string, ProviderProbeResult>>({});
  const [probingId, setProbingId] = useState<string | null>(null);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') close();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close]);

  function invalidateVerification() {
    setDraftProbe(null);
    setFormError('');
  }

  function resetForm() {
    setEditingId(null);
    setLabel('');
    setCustomId('');
    setWireApi('openai-responses');
    setBaseUrl('');
    setAuthMode('env');
    setApiKeyEnv('');
    setApiKey('');
    setHeadersText('');
    setFallbackModelsText('');
    setDraftProbe(null);
    setDefaultModelMode('auto');
    setDefaultModel('');
    setFormError('');
  }

  function startEdit(profile: ProviderProfile) {
    setEditingId(profile.id);
    setLabel(profile.label);
    setCustomId(profile.id);
    setWireApi(profile.wireApi ?? 'openai-responses');
    setBaseUrl(profile.baseUrl ?? '');
    if (profile.apiKeyEnv) {
      setAuthMode('env');
      setApiKeyEnv(profile.apiKeyEnv);
      setApiKey('');
    } else if (profile.hasCredentials) {
      setAuthMode('inline');
      setApiKeyEnv('');
      setApiKey('');
    } else {
      setAuthMode('none');
      setApiKeyEnv('');
      setApiKey('');
    }
    setHeadersText(formatPublicHeadersText(profile.publicHeaders));
    setFallbackModelsText(profile.models?.join(', ') ?? '');
    setDraftProbe(probes[profile.id] ?? null);
    if (profile.defaultModel) {
      setDefaultModel(profile.defaultModel);
      setDefaultModelMode('manual');
    } else {
      setDefaultModel('');
      setDefaultModelMode('auto');
    }
    setFormError('');
    setStatusMessage('');
  }

  const effectiveId = (editingId ?? (customId.trim() || slugifyProviderId(label))).toLowerCase();

  function buildDraftProbePayload() {
    const publicHeaders = parsePublicHeadersText(headersText);
    return {
      wireApi,
      baseUrl: baseUrl.trim(),
      ...(publicHeaders && { publicHeaders }),
      ...(authMode === 'env' && apiKeyEnv.trim() ? { apiKeyEnv: apiKeyEnv.trim() } : {}),
      ...(authMode === 'inline' && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      ...(editingId && authMode === 'inline' && !apiKey.trim() ? { existingId: editingId } : {}),
    };
  }

  const verifyDraftMutation = useMutation({
    mutationFn: async () => {
      setFormError('');
      const payload = buildDraftProbePayload();
      return client.probeProviderDraft(payload);
    },
    onSuccess: (result) => {
      setDraftProbe(result);
      if (result.ok && result.models.length > 0 && defaultModelMode === 'auto' && !defaultModel) {
        // Keep auto by default; user can pick any discovered model from the dropdown.
      } else if (result.ok && defaultModel && result.models.includes(defaultModel)) {
        setDefaultModelMode('upstream');
      }
    },
    onError: (cause) => {
      setDraftProbe(null);
      setFormError(problem(cause));
    },
  });

  const saveMutation = useMutation({
    mutationFn: async ({ verifyFirst }: { verifyFirst: boolean }) => {
      setFormError('');
      const publicHeaders = parsePublicHeadersText(headersText);
      const idToSave = effectiveId;
      if (!providerIdPattern.test(idToSave) || idToSave === nativeProviderId) {
        throw new Error('请填写有效的通道名称或展开高级选项指定小写字母/数字构成的通道 ID。');
      }
      if (verifyFirst && !draftProbe?.ok) {
        const probe = await client.probeProviderDraft(buildDraftProbePayload());
        setDraftProbe(probe);
        if (!probe.ok) {
          throw new Error(
            `网关验证未通过（${probe.error ?? '无法连接'}）。请修正配置后重试，或点击「跳过验证强制保存」。`,
          );
        }
      }
      const fallbackModels = fallbackModelsText
        .split(/[\n,]/)
        .map((m) => m.trim())
        .filter(Boolean);
      const chosenDefault =
        defaultModelMode === 'auto' ? undefined : defaultModel.trim() || undefined;
      return client.upsertProvider({
        id: idToSave,
        label: label.trim(),
        wireApi,
        baseUrl: baseUrl.trim(),
        ...(chosenDefault && { defaultModel: chosenDefault }),
        ...(fallbackModels.length && { models: fallbackModels }),
        ...(publicHeaders && { publicHeaders }),
        ...(authMode === 'env'
          ? { ...(apiKeyEnv.trim() && { apiKeyEnv: apiKeyEnv.trim() }) }
          : authMode === 'inline'
            ? { ...(apiKey.trim() && { apiKey: apiKey.trim() }) }
            : { apiKey: '' }),
      });
    },
    onSuccess: (saved) => {
      const wasEdit = !!editingId;
      if (draftProbe) {
        setProbes((prev) => ({ ...prev, [saved.id]: draftProbe }));
      }
      setStatusMessage(
        wasEdit ? `已更新自定义通道「${saved.label}」。` : `已验证并添加通道「${saved.label}」。`,
      );
      resetForm();
      void cache.invalidateQueries({ queryKey: ['providers'] });
      void cache.invalidateQueries({ queryKey: ['provider-models', saved.id] });
    },
    onError: (cause) => {
      setFormError(problem(cause));
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (providerId: string) => client.deleteProvider(providerId),
    onSuccess: (_res, providerId) => {
      if (editingId === providerId) resetForm();
      setProbes((prev) => {
        const next = { ...prev };
        delete next[providerId];
        return next;
      });
      setStatusMessage('已移除该自定义通道。');
      void cache.invalidateQueries({ queryKey: ['providers'] });
    },
  });

  const probeMutation = useMutation({
    mutationFn: async (providerId: string) => {
      setProbingId(providerId);
      try {
        return await client.probeProvider(providerId);
      } finally {
        setProbingId((current) => (current === providerId ? null : current));
      }
    },
    onSuccess: (result, providerId) => {
      setProbes((prev) => ({ ...prev, [providerId]: result }));
      if (result.ok) {
        void cache.invalidateQueries({ queryKey: ['provider-models', providerId] });
      }
    },
  });

  const errorText =
    formError ||
    (providersQuery.error ? problem(providersQuery.error) : '') ||
    (deleteMutation.error ? problem(deleteMutation.error) : '') ||
    (probeMutation.error ? problem(probeMutation.error) : '');

  const busy = saveMutation.isPending || verifyDraftMutation.isPending;
  const canVerify = baseUrl.trim().length > 0 && !busy;
  const canSubmit =
    label.trim().length > 0 &&
    baseUrl.trim().length > 0 &&
    providerIdPattern.test(effectiveId) &&
    effectiveId !== nativeProviderId &&
    !busy;
  const discoveredModels = draftProbe?.ok ? draftProbe.models : [];

  const list = providersQuery.data ?? [];

  return (
    <div
      className="new-session-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) close();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="providers-dialog-title"
        className="new-session provider-panel"
        data-testid="providers-dialog"
      >
        <header>
          <div className="share-panel-head">
            <h2 id="providers-dialog-title">模型通道与代理网关</h2>
            <p className="share-panel-sub">
              支持通过插件扩展（<code>provider-extensions.json</code>
              ）挂载外部网关，或在此添加并验证自定义网关；模型列表默认从上游实时拉取
            </p>
          </div>
          <button type="button" aria-label="关闭" disabled={busy} onClick={close}>
            ×
          </button>
        </header>

        {errorText && (
          <p role="alert" className="problem">
            {errorText}
          </p>
        )}

        <form
          className="provider-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) saveMutation.mutate({ verifyFirst: true });
          }}
        >
          <div className="new-session-grid">
            <label>
              通道名称
              <input
                value={label}
                disabled={busy}
                placeholder="如 Local Gateway / 自建代理"
                data-testid="provider-label-input"
                onChange={(event) => {
                  setLabel(event.target.value);
                  setFormError('');
                }}
              />
            </label>
            <label>
              上游协议
              <SelectMenu
                variant="field"
                ariaLabel="上游协议"
                testId="provider-wire-select"
                value={wireApi}
                disabled={busy}
                options={(Object.keys(wireApiLabels) as ProviderWireApi[]).map((key) => ({
                  value: key,
                  label: wireApiLabels[key],
                }))}
                onChange={(next) => {
                  setWireApi(next as ProviderWireApi);
                  invalidateVerification();
                }}
              />
            </label>
          </div>

          <label>
            网关 Base URL
            <input
              value={baseUrl}
              disabled={busy}
              placeholder="http://127.0.0.1:4000/v1 或 https://gateway.example.com"
              data-testid="provider-baseurl-input"
              onChange={(event) => {
                setBaseUrl(event.target.value);
                invalidateVerification();
              }}
            />
          </label>

          <div className="provider-auth-box">
            <div className="provider-auth-mode" role="radiogroup" aria-label="鉴权凭据方式">
              <button
                type="button"
                role="radio"
                aria-checked={authMode === 'env'}
                className={'share-pill-btn' + (authMode === 'env' ? ' is-active' : '')}
                onClick={() => {
                  setAuthMode('env');
                  invalidateVerification();
                }}
              >
                环境变量（推荐）
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={authMode === 'inline'}
                className={'share-pill-btn' + (authMode === 'inline' ? ' is-active' : '')}
                onClick={() => {
                  setAuthMode('inline');
                  invalidateVerification();
                }}
              >
                本机密钥（0600）
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={authMode === 'none'}
                className={'share-pill-btn' + (authMode === 'none' ? ' is-active' : '')}
                onClick={() => {
                  setAuthMode('none');
                  setApiKeyEnv('');
                  setApiKey('');
                  invalidateVerification();
                }}
              >
                无需密钥
              </button>
            </div>
            {authMode === 'env' && (
              <input
                value={apiKeyEnv}
                disabled={busy}
                placeholder="环境变量名，如 LOCAL_GATEWAY_API_KEY"
                onChange={(event) => {
                  setApiKeyEnv(event.target.value);
                  invalidateVerification();
                }}
              />
            )}
            {authMode === 'inline' && (
              <input
                type="password"
                autoComplete="off"
                value={apiKey}
                disabled={busy}
                placeholder={
                  editingId
                    ? '留空则沿用已保存的密钥'
                    : '仅保存在本机 0600 配置文件中，绝不返回到前端或共享给访客'
                }
                data-testid="provider-apikey-input"
                onChange={(event) => {
                  setApiKey(event.target.value);
                  invalidateVerification();
                }}
              />
            )}
          </div>

          <div className="provider-verify-row">
            <button
              type="button"
              className="btn"
              disabled={!canVerify}
              data-testid="provider-verify-btn"
              onClick={() => verifyDraftMutation.mutate()}
            >
              <Icon name="check" size={13} />
              <span>{verifyDraftMutation.isPending ? '正在验证上游…' : '验证并拉取模型'}</span>
            </button>
            {draftProbe && (
              <span
                className={'provider-verify-badge ' + (draftProbe.ok ? 'is-ok' : 'is-err')}
                role="status"
                data-testid="provider-verify-result"
              >
                {draftProbe.ok
                  ? `验证通过 · ${draftProbe.latencyMs}ms · 上游发现 ${draftProbe.models.length} 个模型`
                  : `验证失败 · ${draftProbe.error ?? '无法连接'}`}
              </span>
            )}
          </div>

          {(discoveredModels.length > 0 || defaultModelMode === 'manual') && (
            <div className="provider-default-model">
              <label>
                默认模型（可选，新建与 Fork 时可随时从上游模型列表切换）
                {discoveredModels.length > 0 && defaultModelMode !== 'manual' ? (
                  <SelectMenu
                    variant="field"
                    ariaLabel="默认模型"
                    testId="provider-default-model-select"
                    value={defaultModelMode === 'auto' ? '' : defaultModel}
                    disabled={busy}
                    options={[
                      { value: '', label: '自动（使用上游返回的首个模型）' },
                      ...discoveredModels.map((m) => ({ value: m, label: m })),
                      { value: '__manual__', label: '手动指定其他模型名…' },
                    ]}
                    onChange={(val) => {
                      if (val === '__manual__') {
                        setDefaultModelMode('manual');
                      } else if (!val) {
                        setDefaultModelMode('auto');
                        setDefaultModel('');
                      } else {
                        setDefaultModelMode('upstream');
                        setDefaultModel(val);
                      }
                    }}
                  />
                ) : (
                  <div className="provider-manual-row">
                    <input
                      value={defaultModel}
                      disabled={busy}
                      placeholder="输入默认模型名（留空则自动）"
                      data-testid="provider-model-input"
                      onChange={(event) => setDefaultModel(event.target.value)}
                    />
                    {discoveredModels.length > 0 && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          setDefaultModelMode('auto');
                          setDefaultModel('');
                        }}
                      >
                        选上游列表
                      </button>
                    )}
                  </div>
                )}
              </label>
            </div>
          )}

          <details className="provider-advanced">
            <summary>高级选项（通道 ID、自定义请求头、离线兜底模型）</summary>
            <div className="provider-advanced-body">
              <label>
                通道 ID（小写字母/数字/连字符，留空按名称自动生成）
                <input
                  value={editingId ?? customId}
                  disabled={!!editingId || busy}
                  placeholder={slugifyProviderId(label) || '如 my-gateway'}
                  data-testid="provider-id-input"
                  onChange={(event) => setCustomId(event.target.value)}
                />
              </label>
              <label>
                非敏感自定义请求头（每行一条 `Name: Value`，禁止填密钥）
                <textarea
                  rows={2}
                  value={headersText}
                  disabled={busy}
                  placeholder={'X-Route-Env: dev'}
                  onChange={(event) => {
                    setHeadersText(event.target.value);
                    invalidateVerification();
                  }}
                />
              </label>
              <label>
                兜底模型列表（仅当上游不提供 /models 接口时使用，逗号分隔）
                <input
                  value={fallbackModelsText}
                  disabled={busy}
                  placeholder="留空即可，默认自动从上游 /models 拉取"
                  onChange={(event) => setFallbackModelsText(event.target.value)}
                />
              </label>
            </div>
          </details>

          <div className="provider-form-actions">
            {editingId && (
              <button type="button" className="btn" disabled={busy} onClick={resetForm}>
                取消编辑
              </button>
            )}
            {draftProbe && !draftProbe.ok && (
              <button
                type="button"
                className="btn"
                disabled={!canSubmit}
                data-testid="provider-force-save-btn"
                onClick={() => saveMutation.mutate({ verifyFirst: false })}
              >
                跳过验证强制保存
              </button>
            )}
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!canSubmit}
              data-testid="provider-save-btn"
            >
              <Icon name="gateway" size={14} />
              <span>
                {saveMutation.isPending
                  ? '正在验证并保存…'
                  : draftProbe?.ok
                    ? editingId
                      ? '更新通道'
                      : '保存通道'
                    : editingId
                      ? '验证并更新'
                      : '验证并保存'}
              </span>
            </button>
          </div>
        </form>

        {statusMessage && (
          <p role="status" className="share-status-note">
            {statusMessage}
          </p>
        )}

        <section className="share-list-section" aria-label="已加载的模型通道">
          <div className="share-list-head">
            <h3>已加载通道</h3>
            <span>{list.length} 个通道</span>
          </div>
          <ul className="provider-list">
            {list.map((item) => {
              const probe = probes[item.id];
              const isExtension = item.source === 'extension';
              const isCustom = item.mode === 'proxy' && !isExtension;
              return (
                <li
                  key={item.id}
                  className="provider-item"
                  data-testid={`provider-item-${item.id}`}
                >
                  <div className="provider-item-main">
                    <div className="provider-item-title">
                      <strong>{item.label}</strong>
                      <span className="provider-badge">
                        {item.mode === 'native'
                          ? '原生'
                          : isExtension
                            ? `扩展${item.extensionId ? ` · ${item.extensionId}` : ''}`
                            : '自定义'}
                      </span>
                      {item.wireApi && (
                        <span className="provider-badge-muted">{shortWireLabel[item.wireApi]}</span>
                      )}
                      {item.mode === 'proxy' && (
                        <span className="provider-badge-muted">
                          {item.hasCredentials
                            ? item.apiKeyEnv
                              ? `$${item.apiKeyEnv}`
                              : isExtension
                                ? '扩展动态凭据'
                                : '已存密钥'
                            : '无密钥'}
                        </span>
                      )}
                    </div>
                    <div className="provider-item-meta">
                      <code>{item.id}</code>
                      {item.baseUrl && <span>· {item.baseUrl}</span>}
                      {item.defaultModel && <span>· 默认 {item.defaultModel}</span>}
                    </div>
                    {probe && (
                      <p
                        className={'provider-probe-note' + (probe.ok ? ' is-ok' : ' is-err')}
                        role="status"
                      >
                        {probe.ok
                          ? `连通正常 · ${probe.latencyMs}ms · 上游发现 ${probe.models.length} 个模型`
                          : probe.error || '网关不可达'}
                      </p>
                    )}
                  </div>
                  {item.mode === 'proxy' && (
                    <div className="provider-item-actions">
                      <button
                        type="button"
                        className="btn"
                        disabled={probingId === item.id}
                        onClick={() => probeMutation.mutate(item.id)}
                      >
                        {probingId === item.id ? '验证中…' : '验证'}
                      </button>
                      {isCustom && (
                        <>
                          <button type="button" className="btn" onClick={() => startEdit(item)}>
                            编辑
                          </button>
                          <button
                            type="button"
                            className="btn"
                            disabled={deleteMutation.isPending}
                            onClick={() => deleteMutation.mutate(item.id)}
                          >
                            删除
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="provider-security-note">
            扩展通道由 <code>provider-extensions.json</code> 注册；自定义通道保存在本机{' '}
            <code>providers.json</code>（0600），凭据仅在子进程启动时按需注入，绝不修改原生 CLI
            配置，也不对分享访客可见。
          </p>
        </section>
      </section>
    </div>
  );
}

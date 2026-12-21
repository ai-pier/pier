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
import { useLocale } from './i18n.tsx';
import { problem } from './environment.ts';
import { forgetProviderModelCatalog } from './model-catalog-cache.ts';
import { useCoordinatorAssistBridge, type CoordinatorAssistHandler } from './plugin-host.ts';
import { ProvidersAssistHeader } from './workspace/ProvidersAssistHeader.tsx';

const wireApiLabelsZh: Record<ProviderWireApi, string> = {
  'openai-responses': 'OpenAI Responses（Codex CLI）',
  'anthropic-messages': 'Anthropic Messages（Claude Code）',
  'openai-chat': 'OpenAI Chat（需跨协议转换扩展）',
};

const wireApiLabelsEn: Record<ProviderWireApi, string> = {
  'openai-responses': 'OpenAI Responses (Codex CLI)',
  'anthropic-messages': 'Anthropic Messages (Claude Code)',
  'openai-chat': 'OpenAI Chat (requires translator extension)',
};

const shortWireLabel: Record<ProviderWireApi, string> = {
  'anthropic-messages': 'Anthropic Messages',
  'openai-responses': 'OpenAI Responses',
  'openai-chat': 'OpenAI Chat',
};

interface DualGatewayTemplate {
  id: 'magpie' | 'cliproxyapi' | 'litellm' | 'custom';
  nameZh: string;
  nameEn: string;
  prefix: string;
  labelZh: string;
  labelEn: string;
  baseUrl: string;
  hintZh: string;
  hintEn: string;
}

const dualGatewayTemplates: readonly DualGatewayTemplate[] = [
  {
    id: 'magpie',
    nameZh: 'Magpie',
    nameEn: 'Magpie',
    prefix: 'magpie',
    labelZh: 'Magpie',
    labelEn: 'Magpie',
    baseUrl: 'http://127.0.0.1:3425',
    hintZh: '127.0.0.1:3425',
    hintEn: '127.0.0.1:3425',
  },
  {
    id: 'cliproxyapi',
    nameZh: 'CLIProxyAPI',
    nameEn: 'CLIProxyAPI',
    prefix: 'cliproxyapi',
    labelZh: 'CLIProxyAPI',
    labelEn: 'CLIProxyAPI',
    baseUrl: 'http://127.0.0.1:8317',
    hintZh: '127.0.0.1:8317',
    hintEn: '127.0.0.1:8317',
  },
  {
    id: 'litellm',
    nameZh: 'LiteLLM',
    nameEn: 'LiteLLM',
    prefix: 'litellm',
    labelZh: 'LiteLLM',
    labelEn: 'LiteLLM',
    baseUrl: 'http://127.0.0.1:4000',
    hintZh: '127.0.0.1:4000',
    hintEn: '127.0.0.1:4000',
  },
  {
    id: 'custom',
    nameZh: '自定义双协议网关',
    nameEn: 'Custom Dual-Protocol',
    prefix: 'dual-gw',
    labelZh: '自定义网关',
    labelEn: 'Custom Gateway',
    baseUrl: '',
    hintZh: 'Responses + Messages',
    hintEn: 'Responses + Messages',
  },
];

function deriveDualGatewayUrls(rawBaseUrl: string): { codexUrl: string; claudeUrl: string } {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return { codexUrl: '', claudeUrl: '' };
  const withoutV1 = trimmed.replace(/\/v1$/i, '');
  const codexUrl = /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
  const claudeUrl = withoutV1 || trimmed;
  return { codexUrl, claudeUrl };
}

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

export function ProvidersDialog({
  client,
  close,
  isAdmin = true,
  onAssist,
}: {
  client: PierClient;
  close(): void;
  isAdmin?: boolean;
  onAssist?: CoordinatorAssistHandler;
}) {
  const { isEn, pick } = useLocale();
  const bridgeAssist = useCoordinatorAssistBridge();
  const handleAssist = onAssist ?? bridgeAssist;
  const wireApiLabels = isEn ? wireApiLabelsEn : wireApiLabelsZh;
  const cache = useQueryClient();
  const providersQuery = useQuery({
    queryKey: ['providers'],
    queryFn: ({ signal }) => client.providers({ signal }),
    retry: false,
  });

  const [formMode, setFormMode] = useState<'single' | 'dual'>('single');

  // Single-channel form state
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

  // Dual-protocol quick-add form state
  const [dualTemplateId, setDualTemplateId] = useState<DualGatewayTemplate['id']>('magpie');
  const [dualPrefix, setDualPrefix] = useState(dualGatewayTemplates[0].prefix);
  const [dualLabel, setDualLabel] = useState(dualGatewayTemplates[0].labelZh);
  const [dualBaseUrl, setDualBaseUrl] = useState(dualGatewayTemplates[0].baseUrl);
  const [dualAuthMode, setDualAuthMode] = useState<'inline' | 'env' | 'none'>('inline');
  const [dualApiKey, setDualApiKey] = useState('');
  const [dualApiKeyEnv, setDualApiKeyEnv] = useState('');
  const [dualSetDefault, setDualSetDefault] = useState(false);
  const [dualProbe, setDualProbe] = useState<{
    codex: ProviderProbeResult;
    claude: ProviderProbeResult;
  } | null>(null);

  const [formError, setFormError] = useState('');
  const [statusMessage, setStatusMessage] = useState('');
  const [probes, setProbes] = useState<Record<string, ProviderProbeResult>>({});
  const [probingId, setProbingId] = useState<string | null>(null);
  const [togglingDefaultId, setTogglingDefaultId] = useState<string | null>(null);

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

  function invalidateDualProbe() {
    setDualProbe(null);
    setFormError('');
  }

  function applyDualTemplate(template: DualGatewayTemplate) {
    setDualTemplateId(template.id);
    setDualPrefix(template.prefix);
    setDualLabel(isEn ? template.labelEn : template.labelZh);
    setDualBaseUrl(template.baseUrl);
    setDualProbe(null);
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
    setFormMode('single');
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

  const normalizedDualPrefix = dualPrefix.trim().toLowerCase();
  const dualCodexId = normalizedDualPrefix ? `${normalizedDualPrefix}-codex` : '';
  const dualClaudeId = normalizedDualPrefix ? `${normalizedDualPrefix}-claude` : '';
  const { codexUrl: dualCodexUrl, claudeUrl: dualClaudeUrl } = deriveDualGatewayUrls(dualBaseUrl);
  const dualIdsValid =
    Boolean(normalizedDualPrefix) &&
    providerIdPattern.test(dualCodexId) &&
    providerIdPattern.test(dualClaudeId) &&
    dualCodexId !== nativeProviderId &&
    dualClaudeId !== nativeProviderId;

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

  function buildDualAuthPayload(forSave: boolean) {
    if (dualAuthMode === 'env') {
      return dualApiKeyEnv.trim() ? { apiKeyEnv: dualApiKeyEnv.trim() } : {};
    }
    if (dualAuthMode === 'inline') {
      return dualApiKey.trim() ? { apiKey: dualApiKey.trim() } : {};
    }
    return forSave ? { apiKey: '' } : {};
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
        throw new Error(
          pick(
            '请填写有效的通道名称或展开高级选项指定小写字母/数字构成的通道 ID。',
            'Enter a valid gateway name or specify a lowercase alphanumeric ID in Advanced.',
          ),
        );
      }
      if (verifyFirst && !draftProbe?.ok) {
        const probe = await client.probeProviderDraft(buildDraftProbePayload());
        setDraftProbe(probe);
        if (!probe.ok) {
          throw new Error(
            pick(
              `网关验证未通过（${probe.error ?? '无法连接'}）。请修正配置后重试，或点击「跳过验证强制保存」。`,
              `Gateway probe failed (${probe.error ?? 'unreachable'}). Fix settings or click "Save Without Verification".`,
            ),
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
        wasEdit
          ? pick(`已更新自定义通道「${saved.label}」。`, `Updated gateway "${saved.label}".`)
          : pick(
              `已验证并添加通道「${saved.label}」。`,
              `Verified and added gateway "${saved.label}".`,
            ),
      );
      resetForm();
      void cache.invalidateQueries({ queryKey: ['providers'] });
      forgetProviderModelCatalog(cache, client, saved.id);
    },
    onError: (cause) => {
      setFormError(problem(cause));
    },
  });

  const dualProbeMutation = useMutation({
    mutationFn: async () => {
      setFormError('');
      if (!dualCodexUrl || !dualClaudeUrl) {
        throw new Error(
          pick('请先填写有效的双协议网关 Base URL。', 'Enter a valid gateway Base URL first.'),
        );
      }
      const auth = buildDualAuthPayload(false);
      const [codex, claude] = await Promise.all([
        client.probeProviderDraft({
          wireApi: 'openai-responses',
          baseUrl: dualCodexUrl,
          ...auth,
          ...(dualIdsValid ? { existingId: dualCodexId } : {}),
        }),
        client.probeProviderDraft({
          wireApi: 'anthropic-messages',
          baseUrl: dualClaudeUrl,
          ...auth,
          ...(dualIdsValid ? { existingId: dualClaudeId } : {}),
        }),
      ]);
      return { codex, claude };
    },
    onSuccess: (result) => {
      setDualProbe(result);
    },
    onError: (cause) => {
      setDualProbe(null);
      setFormError(problem(cause));
    },
  });

  const dualSaveMutation = useMutation({
    mutationFn: async () => {
      setFormError('');
      if (!dualIdsValid) {
        throw new Error(
          pick(
            '前缀 ID 须由小写字母、数字或连字符组成（长度不超过 56 字符）。',
            'Prefix ID must use lowercase letters, digits, hyphens, or underscores (max 56 chars).',
          ),
        );
      }
      if (!dualCodexUrl || !dualClaudeUrl) {
        throw new Error(
          pick('请填写有效的网关 Base URL（http/https）。', 'Enter a valid http(s) Base URL.'),
        );
      }
      const auth = buildDualAuthPayload(true);
      const displayBase = dualLabel.trim() || normalizedDualPrefix;
      const [codexSaved, claudeSaved] = await Promise.all([
        client.upsertProvider({
          id: dualCodexId,
          label: `${displayBase} · Codex`,
          wireApi: 'openai-responses',
          baseUrl: dualCodexUrl,
          ...auth,
        }),
        client.upsertProvider({
          id: dualClaudeId,
          label: `${displayBase} · Claude`,
          wireApi: 'anthropic-messages',
          baseUrl: dualClaudeUrl,
          ...auth,
        }),
      ]);
      if (dualSetDefault) {
        await client.setProviderDefault('openai-responses', codexSaved.id);
        await client.setProviderDefault('anthropic-messages', claudeSaved.id);
      }
      return { codexSaved, claudeSaved, setDefault: dualSetDefault };
    },
    onSuccess: ({ codexSaved, claudeSaved, setDefault }) => {
      if (dualProbe) {
        setProbes((prev) => ({
          ...prev,
          [codexSaved.id]: dualProbe.codex,
          [claudeSaved.id]: dualProbe.claude,
        }));
      }
      setStatusMessage(
        setDefault
          ? pick(
              `已添加双协议网关「${codexSaved.id}」与「${claudeSaved.id}」，并设为 Codex / Claude Code 默认网关。`,
              `Saved "${codexSaved.id}" & "${claudeSaved.id}" and set both as default gateways.`,
            )
          : pick(
              `已添加双协议网关「${codexSaved.id}」与「${claudeSaved.id}」。`,
              `Saved dual-protocol gateways "${codexSaved.id}" & "${claudeSaved.id}".`,
            ),
      );
      void cache.invalidateQueries({ queryKey: ['providers'] });
      void cache.invalidateQueries({ queryKey: ['provider-defaults'] });
      forgetProviderModelCatalog(cache, client, codexSaved.id, claudeSaved.id);
    },
    onError: (cause) => {
      setFormError(problem(cause));
    },
  });

  const setDefaultMutation = useMutation({
    mutationFn: async (target: {
      id: string;
      wireApi: ProviderWireApi;
      nextDefault: boolean;
      label: string;
    }) => {
      setFormError('');
      setTogglingDefaultId(target.id);
      try {
        return await client.setProviderDefault(
          target.wireApi,
          target.nextDefault ? target.id : null,
        );
      } finally {
        setTogglingDefaultId((current) => (current === target.id ? null : current));
      }
    },
    onSuccess: (_res, target) => {
      setStatusMessage(
        target.nextDefault
          ? pick(
              `已将「${target.label}」设为 ${shortWireLabel[target.wireApi]} 默认网关，新建对应会话将自动使用。`,
              `Set "${target.label}" as default ${shortWireLabel[target.wireApi]} gateway for new sessions.`,
            )
          : pick(
              `已取消 ${shortWireLabel[target.wireApi]} 默认网关，新建对应会话将恢复走原生通道。`,
              `Cleared default ${shortWireLabel[target.wireApi]} gateway; new sessions will use Native.`,
            ),
      );
      void cache.invalidateQueries({ queryKey: ['providers'] });
      void cache.invalidateQueries({ queryKey: ['provider-defaults'] });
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
      setStatusMessage(pick('已移除该自定义通道。', 'Removed custom gateway.'));
      forgetProviderModelCatalog(cache, client, providerId);
      void cache.invalidateQueries({ queryKey: ['providers'] });
      void cache.invalidateQueries({ queryKey: ['provider-defaults'] });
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
      if (result.ok) forgetProviderModelCatalog(cache, client, providerId);
    },
  });

  const errorText =
    formError ||
    (providersQuery.error ? problem(providersQuery.error) : '') ||
    (deleteMutation.error ? problem(deleteMutation.error) : '') ||
    (probeMutation.error ? problem(probeMutation.error) : '');

  const busy =
    saveMutation.isPending ||
    verifyDraftMutation.isPending ||
    dualProbeMutation.isPending ||
    dualSaveMutation.isPending;
  const canVerify = baseUrl.trim().length > 0 && !busy;
  const canSubmit =
    label.trim().length > 0 &&
    baseUrl.trim().length > 0 &&
    providerIdPattern.test(effectiveId) &&
    effectiveId !== nativeProviderId &&
    !busy;
  const canDualProbe = dualBaseUrl.trim().length > 0 && !busy;
  const canDualSave = dualIdsValid && dualBaseUrl.trim().length > 0 && !busy;
  const discoveredModels = draftProbe?.ok ? draftProbe.models : [];

  const list = providersQuery.data ?? [];
  const customProxies = list.filter((p) => p.mode === 'proxy');
  const defaultProxies = customProxies.filter((p) => p.isDefault);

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
            <h2 id="providers-dialog-title">
              {pick('模型通道与代理网关', 'Model Providers & Gateways')}
            </h2>
            <p className="share-panel-sub">
              {pick(
                <>
                  支持按协议设置默认网关（新建会话自动生效，绝不改道已有原生会话）；可单协议添加或一键配置双协议网关
                </>,
                <>
                  Configure per-protocol default gateways for new sessions (existing native sessions
                  are never altered), or add single / dual-protocol gateways in one click.
                </>,
              )}
            </p>
          </div>
          <button type="button" aria-label={pick('关闭', 'Close')} disabled={busy} onClick={close}>
            ×
          </button>
        </header>

        {handleAssist && isAdmin && (
          <ProvidersAssistHeader
            customCount={customProxies.length}
            defaultCount={defaultProxies.length}
            disabled={busy}
            onAssist={handleAssist}
          />
        )}

        {errorText && (
          <p role="alert" className="problem">
            {errorText}
          </p>
        )}

        <div
          className="provider-mode-tabs"
          role="tablist"
          aria-label={pick('通道添加模式', 'Provider setup mode')}
        >
          <button
            type="button"
            role="tab"
            aria-selected={formMode === 'single'}
            className={'provider-mode-tab' + (formMode === 'single' ? ' is-active' : '')}
            data-testid="provider-mode-single"
            disabled={busy}
            onClick={() => {
              setFormMode('single');
              setFormError('');
            }}
          >
            <Icon name="gateway" size={13} />
            <span>
              {editingId
                ? pick('编辑单协议通道', 'Edit Single Channel')
                : pick('单协议通道', 'Single Channel')}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={formMode === 'dual'}
            className={'provider-mode-tab' + (formMode === 'dual' ? ' is-active' : '')}
            data-testid="provider-mode-dual"
            disabled={busy}
            onClick={() => {
              setFormMode('dual');
              setFormError('');
            }}
          >
            <Icon name="layers" size={13} />
            <span>{pick('双协议网关一键添加', 'Dual-Protocol Quick Add')}</span>
          </button>
        </div>

        {formMode === 'single' ? (
          <form
            className="provider-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (canSubmit) saveMutation.mutate({ verifyFirst: true });
            }}
          >
            <div className="new-session-grid">
              <label>
                {pick('通道名称', 'Gateway Name')}
                <input
                  value={label}
                  disabled={busy}
                  placeholder={pick('如 Local Gateway / 自建代理', 'e.g. Local Gateway')}
                  data-testid="provider-label-input"
                  onChange={(event) => {
                    setLabel(event.target.value);
                    setFormError('');
                  }}
                />
              </label>
              <label>
                {pick('上游协议', 'Upstream Wire API')}
                <SelectMenu
                  variant="field"
                  ariaLabel={pick('上游协议', 'Upstream Wire API')}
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
              {pick('网关 Base URL', 'Gateway Base URL')}
              <input
                value={baseUrl}
                disabled={busy}
                placeholder={pick(
                  'http://127.0.0.1:4000/v1 或 https://gateway.example.com',
                  'http://127.0.0.1:4000/v1 or https://gateway.example.com',
                )}
                data-testid="provider-baseurl-input"
                onChange={(event) => {
                  setBaseUrl(event.target.value);
                  invalidateVerification();
                }}
              />
            </label>

            <div className="provider-auth-box">
              <div
                className="provider-auth-mode"
                role="radiogroup"
                aria-label={pick('鉴权凭据方式', 'Credential Mode')}
              >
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
                  {pick('环境变量（推荐）', 'Env Variable (Recommended)')}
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
                  {pick('本机密钥（0600）', 'Local Key (0600)')}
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
                  {pick('无需密钥', 'No Key')}
                </button>
              </div>
              {authMode === 'env' && (
                <input
                  value={apiKeyEnv}
                  disabled={busy}
                  placeholder={pick(
                    '环境变量名，如 LOCAL_GATEWAY_API_KEY',
                    'Env var name, e.g. LOCAL_GATEWAY_API_KEY',
                  )}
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
                      ? pick('留空则沿用已保存的密钥', 'Leave blank to keep saved key')
                      : pick(
                          '仅保存在本机 0600 配置文件中，绝不返回到前端或共享给访客',
                          'Stored locally in 0600 config; never exposed to UI or share guests',
                        )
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
                <span>
                  {verifyDraftMutation.isPending
                    ? pick('正在验证上游…', 'Probing upstream…')
                    : pick('验证并拉取模型', 'Verify & Fetch Models')}
                </span>
              </button>
              {draftProbe && (
                <span
                  className={'provider-verify-badge ' + (draftProbe.ok ? 'is-ok' : 'is-err')}
                  role="status"
                  data-testid="provider-verify-result"
                >
                  {draftProbe.ok
                    ? pick(
                        `验证通过 · ${draftProbe.latencyMs}ms · 上游发现 ${draftProbe.models.length} 个模型`,
                        `Verified · ${draftProbe.latencyMs}ms · ${draftProbe.models.length} models`,
                      )
                    : pick(
                        `验证失败 · ${draftProbe.error ?? '无法连接'}`,
                        `Failed · ${draftProbe.error ?? 'Unreachable'}`,
                      )}
                </span>
              )}
            </div>

            {(discoveredModels.length > 0 || defaultModelMode === 'manual') && (
              <div className="provider-default-model">
                <label>
                  {pick(
                    '默认模型（可选，新建与 Fork 时可随时从上游模型列表切换）',
                    'Default Model (optional, switchable per session or fork)',
                  )}
                  {discoveredModels.length > 0 && defaultModelMode !== 'manual' ? (
                    <SelectMenu
                      variant="field"
                      ariaLabel={pick('默认模型', 'Default Model')}
                      testId="provider-default-model-select"
                      value={defaultModelMode === 'auto' ? '' : defaultModel}
                      disabled={busy}
                      options={[
                        {
                          value: '',
                          label: pick(
                            '自动（使用上游返回的首个模型）',
                            'Auto (first upstream model)',
                          ),
                        },
                        ...discoveredModels.map((m) => ({ value: m, label: m })),
                        {
                          value: '__manual__',
                          label: pick('手动指定其他模型名…', 'Specify custom model ID…'),
                        },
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
                        placeholder={pick(
                          '输入默认模型名（留空则自动）',
                          'Enter default model ID (optional)',
                        )}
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
                          {pick('选上游列表', 'Use Upstream List')}
                        </button>
                      )}
                    </div>
                  )}
                </label>
              </div>
            )}

            <details className="provider-advanced">
              <summary>
                {pick(
                  '高级选项（通道 ID、自定义请求头、离线兜底模型）',
                  'Advanced (Channel ID, Public Headers, Fallback Models)',
                )}
              </summary>
              <div className="provider-advanced-body">
                <label>
                  {pick(
                    '通道 ID（小写字母/数字/连字符，留空按名称自动生成）',
                    'Channel ID (lowercase alphanumeric, auto-derived if blank)',
                  )}
                  <input
                    value={editingId ?? customId}
                    disabled={!!editingId || busy}
                    placeholder={slugifyProviderId(label) || pick('如 my-gateway', 'e.g. my-gw')}
                    data-testid="provider-id-input"
                    onChange={(event) => setCustomId(event.target.value)}
                  />
                </label>
                <label>
                  {pick(
                    '非敏感自定义请求头（每行一条 Name: Value，禁止填密钥）',
                    'Non-secret Public Headers (one Name: Value per line)',
                  )}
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
                  {pick(
                    '兜底模型列表（仅当上游不提供 /models 接口时使用，逗号分隔）',
                    'Fallback Models (comma-separated, used if /models is unavailable)',
                  )}
                  <input
                    value={fallbackModelsText}
                    disabled={busy}
                    placeholder={pick(
                      '留空即可，默认自动从上游 /models 拉取',
                      'Leave blank to auto-discover from /models',
                    )}
                    onChange={(event) => setFallbackModelsText(event.target.value)}
                  />
                </label>
              </div>
            </details>

            <div className="provider-form-actions">
              {editingId && (
                <button type="button" className="btn" disabled={busy} onClick={resetForm}>
                  {pick('取消编辑', 'Cancel Edit')}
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
                  {pick('跳过验证强制保存', 'Save Without Verification')}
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
                    ? pick('正在验证并保存…', 'Verifying & Saving…')
                    : draftProbe?.ok
                      ? editingId
                        ? pick('更新通道', 'Update Channel')
                        : pick('保存通道', 'Save Channel')
                      : editingId
                        ? pick('验证并更新', 'Verify & Update')
                        : pick('验证并保存', 'Verify & Save')}
                </span>
              </button>
            </div>
          </form>
        ) : (
          <form
            className="provider-form provider-dual-form"
            data-testid="provider-dual-panel"
            onSubmit={(event) => {
              event.preventDefault();
              if (canDualSave) dualSaveMutation.mutate();
            }}
          >
            <div
              className="provider-dual-templates"
              role="group"
              aria-label={pick('双协议网关预设模板', 'Dual-protocol gateway presets')}
            >
              {dualGatewayTemplates.map((tpl) => {
                const active = dualTemplateId === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    className={'provider-template-card' + (active ? ' is-active' : '')}
                    data-testid={`dual-template-${tpl.id}`}
                    disabled={busy}
                    onClick={() => applyDualTemplate(tpl)}
                  >
                    <strong>{isEn ? tpl.nameEn : tpl.nameZh}</strong>
                    <small>{isEn ? tpl.hintEn : tpl.hintZh}</small>
                  </button>
                );
              })}
            </div>

            <div className="new-session-grid">
              <label>
                {pick('前缀 ID', 'Prefix ID')}
                <input
                  value={dualPrefix}
                  disabled={busy}
                  placeholder="magpie / cliproxyapi / litellm"
                  data-testid="dual-prefix-input"
                  onChange={(event) => {
                    setDualPrefix(event.target.value);
                    invalidateDualProbe();
                  }}
                />
              </label>
              <label>
                {pick('网关展示名称（可选）', 'Display Name (optional)')}
                <input
                  value={dualLabel}
                  disabled={busy}
                  placeholder={pick('留空使用前缀 ID', 'Defaults to prefix ID')}
                  data-testid="dual-label-input"
                  onChange={(event) => {
                    setDualLabel(event.target.value);
                    setFormError('');
                  }}
                />
              </label>
            </div>

            <label>
              {pick(
                '网关 Base URL（自动为 Codex 规范 /v1）',
                'Gateway Base URL (auto /v1 for Codex)',
              )}
              <input
                value={dualBaseUrl}
                disabled={busy}
                placeholder="http://127.0.0.1:3425"
                data-testid="dual-baseurl-input"
                onChange={(event) => {
                  setDualBaseUrl(event.target.value);
                  invalidateDualProbe();
                }}
              />
            </label>

            <div className="provider-dual-preview" data-testid="dual-preview-box">
              <div className="provider-dual-preview-row">
                <span className="provider-badge">Codex</span>
                <code>{dualCodexId || '<id>-codex'}</code>
                <span className="provider-dual-url">
                  {dualCodexUrl || 'http://127.0.0.1:.../v1'}
                </span>
                {dualProbe && (
                  <span
                    className={
                      'provider-dual-probe-tag ' + (dualProbe.codex.ok ? 'is-ok' : 'is-err')
                    }
                    data-testid="dual-probe-codex"
                  >
                    {dualProbe.codex.ok
                      ? pick(
                          `正常 · ${dualProbe.codex.latencyMs}ms · ${dualProbe.codex.models.length} 模型`,
                          `OK · ${dualProbe.codex.latencyMs}ms · ${dualProbe.codex.models.length} models`,
                        )
                      : dualProbe.codex.error || pick('连接失败', 'Failed')}
                  </span>
                )}
              </div>
              <div className="provider-dual-preview-row">
                <span className="provider-badge">Claude</span>
                <code>{dualClaudeId || '<id>-claude'}</code>
                <span className="provider-dual-url">{dualClaudeUrl || 'http://127.0.0.1:...'}</span>
                {dualProbe && (
                  <span
                    className={
                      'provider-dual-probe-tag ' + (dualProbe.claude.ok ? 'is-ok' : 'is-err')
                    }
                    data-testid="dual-probe-claude"
                  >
                    {dualProbe.claude.ok
                      ? pick(
                          `正常 · ${dualProbe.claude.latencyMs}ms · ${dualProbe.claude.models.length} 模型`,
                          `OK · ${dualProbe.claude.latencyMs}ms · ${dualProbe.claude.models.length} models`,
                        )
                      : dualProbe.claude.error || pick('连接失败', 'Failed')}
                  </span>
                )}
              </div>
            </div>

            <div className="provider-auth-box">
              <div
                className="provider-auth-mode"
                role="radiogroup"
                aria-label={pick('双协议鉴权凭据', 'Dual-protocol credential mode')}
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={dualAuthMode === 'inline'}
                  className={'share-pill-btn' + (dualAuthMode === 'inline' ? ' is-active' : '')}
                  onClick={() => {
                    setDualAuthMode('inline');
                    invalidateDualProbe();
                  }}
                >
                  {pick('本机密钥（可选）', 'Local Key (Optional)')}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={dualAuthMode === 'env'}
                  className={'share-pill-btn' + (dualAuthMode === 'env' ? ' is-active' : '')}
                  onClick={() => {
                    setDualAuthMode('env');
                    invalidateDualProbe();
                  }}
                >
                  {pick('环境变量', 'Env Variable')}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={dualAuthMode === 'none'}
                  className={'share-pill-btn' + (dualAuthMode === 'none' ? ' is-active' : '')}
                  onClick={() => {
                    setDualAuthMode('none');
                    setDualApiKey('');
                    setDualApiKeyEnv('');
                    invalidateDualProbe();
                  }}
                >
                  {pick('无需密钥', 'No Key')}
                </button>
              </div>
              {dualAuthMode === 'inline' && (
                <input
                  type="password"
                  autoComplete="off"
                  value={dualApiKey}
                  disabled={busy}
                  placeholder={pick(
                    '可选 API Key（留空表示无需密钥或沿用已存密钥）',
                    'Optional API key (leave blank if not required)',
                  )}
                  data-testid="dual-apikey-input"
                  onChange={(event) => {
                    setDualApiKey(event.target.value);
                    invalidateDualProbe();
                  }}
                />
              )}
              {dualAuthMode === 'env' && (
                <input
                  value={dualApiKeyEnv}
                  disabled={busy}
                  placeholder={pick(
                    '环境变量名，如 GATEWAY_API_KEY',
                    'Env var name, e.g. GATEWAY_API_KEY',
                  )}
                  data-testid="dual-apikey-env-input"
                  onChange={(event) => {
                    setDualApiKeyEnv(event.target.value);
                    invalidateDualProbe();
                  }}
                />
              )}
            </div>

            <label className="provider-default-check">
              <input
                type="checkbox"
                checked={dualSetDefault}
                disabled={busy}
                data-testid="dual-set-default-checkbox"
                onChange={(event) => setDualSetDefault(event.target.checked)}
              />
              <span>
                {pick(
                  '同时设为默认网关（Codex + Claude Code）',
                  'Set both as default gateways (Codex + Claude Code)',
                )}
                <small className="provider-default-check-hint">
                  {pick(
                    '可选：仅当你希望新建会话默认走这两个通道时勾选；不勾选则保持原生，之后可随时在通道列表点星标设置。',
                    'Optional: only check if new sessions should use these gateways by default. Otherwise Native stays default; star any channel later.',
                  )}
                </small>
              </span>
            </label>

            <div className="provider-form-actions">
              <button
                type="button"
                className="btn"
                disabled={!canDualProbe}
                data-testid="dual-probe-btn"
                onClick={() => dualProbeMutation.mutate()}
              >
                <Icon name="check" size={13} />
                <span>
                  {dualProbeMutation.isPending
                    ? pick('正在探测双通道…', 'Probing both endpoints…')
                    : pick('一键双通道探针', 'Probe Both Endpoints')}
                </span>
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={!canDualSave}
                data-testid="dual-save-btn"
              >
                <Icon name="layers" size={14} />
                <span>
                  {dualSaveMutation.isPending
                    ? pick('正在创建双通道…', 'Saving dual channels…')
                    : pick('一键创建双协议通道', 'Save Dual-Protocol Gateways')}
                </span>
              </button>
            </div>
          </form>
        )}

        {statusMessage && (
          <p role="status" className="share-status-note">
            {statusMessage}
          </p>
        )}

        <section
          className="share-list-section"
          aria-label={pick('已加载的模型通道', 'Loaded Model Providers')}
        >
          <div className="share-list-head">
            <h3>{pick('已加载通道', 'Loaded Channels')}</h3>
            <span>
              {pick(
                `${list.length} 个通道${defaultProxies.length ? ` · ${defaultProxies.length} 项默认` : ''}`,
                `${list.length} channels${defaultProxies.length ? ` · ${defaultProxies.length} default` : ''}`,
              )}
            </span>
          </div>
          <ul className="provider-list">
            {list.map((item) => {
              const probe = probes[item.id];
              const isExtension = item.source === 'extension';
              const isCustom = item.mode === 'proxy' && !isExtension;
              const isDefaultProxy = item.mode === 'proxy' && item.isDefault === true;
              return (
                <li
                  key={item.id}
                  className={'provider-item' + (isDefaultProxy ? ' is-default' : '')}
                  data-testid={`provider-item-${item.id}`}
                >
                  <div className="provider-item-main">
                    <div className="provider-item-title">
                      <strong>
                        {item.mode === 'native'
                          ? defaultProxies.length > 0
                            ? pick('原生', 'Native')
                            : pick('原生（默认）', 'Native (Default)')
                          : item.label}
                      </strong>
                      {isDefaultProxy && (
                        <span
                          className="provider-badge-default"
                          data-testid={`provider-default-badge-${item.id}`}
                        >
                          <Icon name="star" size={11} />
                          <span>{pick('默认网关', 'Default')}</span>
                        </span>
                      )}
                      <span className="provider-badge">
                        {item.mode === 'native'
                          ? pick('原生', 'Native')
                          : isExtension
                            ? pick(
                                `扩展${item.extensionId ? ` · ${item.extensionId}` : ''}`,
                                `Ext${item.extensionId ? ` · ${item.extensionId}` : ''}`,
                              )
                            : pick('自定义', 'Custom')}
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
                                ? pick('扩展动态凭据', 'Dynamic Ext Creds')
                                : pick('已存密钥', 'Stored Key')
                            : pick('无密钥', 'No Key')}
                        </span>
                      )}
                    </div>
                    <div className="provider-item-meta">
                      <code>{item.id}</code>
                      {item.baseUrl && <span>· {item.baseUrl}</span>}
                      {item.defaultModel && (
                        <span>
                          · {pick('默认模型', 'Model')} {item.defaultModel}
                        </span>
                      )}
                      {item.mode === 'native' && defaultProxies.length > 0 && (
                        <span>
                          ·{' '}
                          {pick(
                            '未设默认代理的协议及已有原生会话仍走原生',
                            'Used for protocols without a default gateway and existing native sessions',
                          )}
                        </span>
                      )}
                    </div>
                    {probe && (
                      <p
                        className={'provider-probe-note' + (probe.ok ? ' is-ok' : ' is-err')}
                        role="status"
                      >
                        {probe.ok
                          ? pick(
                              `连通正常 · ${probe.latencyMs}ms · 上游发现 ${probe.models.length} 个模型`,
                              `Healthy · ${probe.latencyMs}ms · ${probe.models.length} upstream models`,
                            )
                          : probe.error || pick('网关不可达', 'Gateway unreachable')}
                      </p>
                    )}
                  </div>
                  {item.mode === 'proxy' && (
                    <div className="provider-item-actions">
                      {item.wireApi && (
                        <button
                          type="button"
                          className={
                            'btn provider-default-btn' + (isDefaultProxy ? ' is-default' : '')
                          }
                          aria-pressed={isDefaultProxy}
                          disabled={togglingDefaultId === item.id || busy}
                          data-testid={`provider-default-btn-${item.id}`}
                          title={
                            isDefaultProxy
                              ? pick(
                                  '点击取消该协议默认网关，恢复走原生',
                                  'Click to unset default gateway and restore Native',
                                )
                              : pick(
                                  '设为该协议新建会话的默认网关',
                                  'Set as default gateway for new sessions on this protocol',
                                )
                          }
                          onClick={() =>
                            setDefaultMutation.mutate({
                              id: item.id,
                              wireApi: item.wireApi!,
                              nextDefault: !isDefaultProxy,
                              label: item.label,
                            })
                          }
                        >
                          <Icon name="star" size={13} />
                          <span>
                            {isDefaultProxy
                              ? pick('默认网关', 'Default')
                              : pick('设为默认', 'Set Default')}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn"
                        disabled={probingId === item.id}
                        onClick={() => probeMutation.mutate(item.id)}
                      >
                        {probingId === item.id
                          ? pick('验证中…', 'Probing…')
                          : pick('验证', 'Verify')}
                      </button>
                      {isCustom && (
                        <>
                          <button type="button" className="btn" onClick={() => startEdit(item)}>
                            {pick('编辑', 'Edit')}
                          </button>
                          <button
                            type="button"
                            className="btn"
                            disabled={deleteMutation.isPending}
                            onClick={() => deleteMutation.mutate(item.id)}
                          >
                            {pick('删除', 'Delete')}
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
            {pick(
              <>
                扩展通道由 <code>provider-extensions.json</code> 注册；自定义通道保存在本机{' '}
                <code>providers.json</code>（0600），默认网关映射独立保存在{' '}
                <code>provider-defaults.json</code>
                （0600），凭据仅在子进程启动时按需注入，绝不修改原生 CLI 配置，也不对分享访客可见。
              </>,
              <>
                Extension providers come from <code>provider-extensions.json</code>; custom gateways
                live in local <code>providers.json</code> (0600) and default mappings in{' '}
                <code>provider-defaults.json</code> (0600). Credentials are injected per child
                process only and never modify native CLI configs or leak to share guests.
              </>,
            )}
          </p>
        </section>
      </section>
    </div>
  );
}

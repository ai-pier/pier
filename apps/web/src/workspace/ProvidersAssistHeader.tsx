import { PierAssistBar, type PierAssistPreset } from '@ai-pier/react';
import { useLocale } from '../i18n.tsx';
import type { CoordinatorAssistHandler } from '../plugin-host.ts';

export interface ProvidersAssistHeaderProps {
  customCount: number;
  defaultCount: number;
  disabled?: boolean;
  onAssist: CoordinatorAssistHandler;
}

export function ProvidersAssistHeader({
  customCount,
  defaultCount,
  disabled = false,
  onAssist,
}: ProvidersAssistHeaderProps) {
  const { locale, isEn, pick } = useLocale();

  const statusSummary = isEn
    ? `${customCount} custom ${customCount === 1 ? 'gateway' : 'gateways'} configured${defaultCount > 0 ? ` (${defaultCount} default)` : ''} · Security: keep API keys inside this dialog only — never paste secrets into chat.`
    : `已配置 ${customCount} 个自定义通道${defaultCount > 0 ? `（${defaultCount} 个默认）` : ''} · 安全提示：API Key 等密钥请留在本弹窗内安全录入，绝不贴进聊天框。`;

  const presets: readonly PierAssistPreset[] = [
    {
      id: 'probe-gateways',
      label: pick('探测本机与已有通道可用性', 'Probe local & saved gateways'),
      icon: 'compass',
      delivery: 'send-if-ready',
      intent: isEn
        ? 'Help me check connectivity and model discovery for my configured gateways or local proxy ports, without asking me to paste any API keys into chat.'
        : '帮我探测本机常见代理端口或检查已有模型通道的连通性与可用模型（注意：API Key 我只留在弹窗里填，不发到聊天框）',
    },
    {
      id: 'setup-dual-gateway',
      label: pick('配好双协议模型网关', 'Set up dual-protocol gateway'),
      icon: 'bolt',
      delivery: 'draft',
      intent: isEn
        ? 'Help me verify the Base URL and wire APIs for a dual-protocol gateway (OpenAI Responses + Anthropic Messages) and guide me on filling the key safely in the dialog.'
        : '帮我核对双协议网关（OpenAI Responses + Anthropic Messages）的 Base URL 与协议路径，并指导我安全配置（密钥我自己在弹窗录入）',
    },
    {
      id: 'review-default-provider',
      label: pick('检查并调整默认通道', 'Review default gateways'),
      icon: 'sliders',
      delivery: 'draft',
      intent: isEn
        ? 'Review my current default gateways per protocol and help decide which provider should be default for new sessions.'
        : '帮我检查当前各协议的默认模型通道配置，确认新建会话是否走最合适的网关',
    },
  ];

  return (
    <PierAssistBar
      variant="compact"
      testId="providers-assist-bar"
      capability="providers"
      targetScope="hub-local"
      skillHint="ai-pier"
      locale={locale}
      disabled={disabled}
      title={pick(
        '不知怎么填通道参数？用独立会话让 Agent 帮你探测并配好',
        'Not sure about gateway parameters? Configure with a new Agent session',
      )}
      statusSummary={statusSummary}
      presets={presets}
      placeholder={pick(
        '例：探测本机 4000 端口代理并核对路径（密钥不贴聊天框）',
        'e.g. Probe local proxy on port 4000 (keep keys in dialog)',
      )}
      submitLabel={pick('让 Agent 帮我配', 'Ask Agent')}
      inputDelivery="draft"
      onAssist={onAssist}
    />
  );
}

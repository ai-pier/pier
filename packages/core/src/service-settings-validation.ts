import type { Adapter } from './adapter.ts';
import { PierError } from './error.ts';
import { nativeProviderId } from './providers.ts';
import { assertServiceTierAllowedInCatalog, type ReplySettings } from './replies.ts';

/**
 * Fail-closed validation for explicit `serviceTier` on native Create / Send / Fork
 * paths against the originating adapter's authoritative model catalog.
 */
export async function assertNativeServiceTierAllowed(input: {
  adapter: Pick<Adapter, 'createModels' | 'replyModels'>;
  kind: 'create' | 'send' | 'fork';
  settings: ReplySettings | undefined;
  provider?: string;
  cwd?: string;
  nativeId?: string;
}): Promise<void> {
  const { adapter, kind, settings, provider, cwd, nativeId } = input;
  if (!settings?.serviceTier) return;
  if (provider && provider !== nativeProviderId) return;

  const loadCatalog =
    kind === 'create'
      ? adapter.createModels && cwd !== undefined
        ? () => adapter.createModels!(cwd)
        : undefined
      : kind === 'send'
        ? adapter.replyModels && nativeId !== undefined
          ? () => adapter.replyModels!(nativeId)
          : undefined
        : adapter.replyModels && nativeId !== undefined
          ? () => adapter.replyModels!(nativeId)
          : adapter.createModels && cwd !== undefined
            ? () => adapter.createModels!(cwd)
            : undefined;

  if (!loadCatalog) {
    throw new PierError(
      'reply_settings_unavailable',
      '此来源由原生客户端管理模型设置。',
      409,
      undefined,
      {
        reason: 'managed',
        fields: [
          ...(settings.model ? (['model'] as const) : []),
          ...(settings.effort ? (['effort'] as const) : []),
          'serviceTier',
        ],
        requested: settings,
      },
    );
  }
  const catalog = await loadCatalog();
  assertServiceTierAllowedInCatalog(catalog, settings);
}

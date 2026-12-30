import type { Adapter } from './adapter.ts';
import { PierError } from './error.ts';
import { nativeProviderId } from './providers.ts';
import {
  assertEffortAllowedInCatalog,
  assertServiceTierAllowedInCatalog,
  type ReplySettings,
} from './replies.ts';

export interface NativeReplySettingsValidationInput {
  adapter: Pick<Adapter, 'createModels' | 'replyModels'>;
  kind: 'create' | 'send' | 'fork';
  settings: ReplySettings | undefined;
  provider?: string;
  cwd?: string;
  nativeId?: string;
}

/**
 * Fail-closed validation for explicit `effort` and `serviceTier` on native
 * Create / Send / Fork paths against the originating adapter's authoritative
 * model catalog before any native session creation or turn side effect.
 * Returns normalized settings (e.g. canonicalizing effort casing to the catalog id).
 */
export async function assertNativeReplySettingsAllowed(
  input: NativeReplySettingsValidationInput,
): Promise<ReplySettings | undefined> {
  const { adapter, kind, settings, provider, cwd, nativeId } = input;
  if (!settings?.effort && !settings?.serviceTier) return settings;
  if (provider && provider !== nativeProviderId) return settings;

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
          ...(settings.serviceTier ? (['serviceTier'] as const) : []),
        ],
        requested: settings,
      },
    );
  }
  const catalog = await loadCatalog();
  let next = settings;
  if (next.effort) {
    const canonicalEffort = assertEffortAllowedInCatalog(catalog, next);
    if (canonicalEffort && canonicalEffort !== next.effort) {
      next = { ...next, effort: canonicalEffort };
    }
  }
  if (next.serviceTier) assertServiceTierAllowedInCatalog(catalog, next);
  return next;
}

/**
 * Fail-closed validation for explicit `serviceTier` on native Create / Send / Fork
 * paths against the originating adapter's authoritative model catalog.
 */
export async function assertNativeServiceTierAllowed(
  input: NativeReplySettingsValidationInput,
): Promise<void> {
  if (!input.settings?.serviceTier) return;
  await assertNativeReplySettingsAllowed({
    ...input,
    settings: {
      ...(input.settings.model ? { model: input.settings.model } : {}),
      serviceTier: input.settings.serviceTier,
    },
  });
}

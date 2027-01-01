import { useEffect, useMemo, useState } from 'react';
import type { PierGenericWebSlotContext, PierWebPluginHost } from '@ai-pier/core/plugin';
import { nativeProviderId, type Agent, type TrustDomain } from '@ai-pier/core';
import type { StandbyLinkedRecipe, StandbyRecipeSlot } from '../model.ts';
import { wouldCreateRecipeCycle } from '../recipe-links.ts';
import { useStandbySnapshot, type StandbyWebStore } from './store.ts';

interface RecipeSlotSummary {
  readonly agent?: Agent;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
}

interface RecipeOption {
  readonly id: string;
  readonly name: string;
  readonly source: 'recommended' | 'custom' | 'official';
  readonly lead?: RecipeSlotSummary;
  readonly worker?: RecipeSlotSummary;
  readonly trustDomain?: TrustDomain;
}

interface ParsedRecipeFooterPayload {
  readonly activeRecipeId?: string;
  readonly activeRecipeName?: string;
  readonly activeLead?: RecipeSlotSummary;
  readonly activeWorker?: RecipeSlotSummary;
  readonly recipes: readonly RecipeOption[];
  readonly onLinkedRecipeChange?: (recipeId: string | undefined) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseTrustDomain(value: unknown): TrustDomain | undefined {
  if (value === 'internal' || value === 'external' || value === 'custom') return value;
  return undefined;
}

function parseSlotSummary(raw: unknown): RecipeSlotSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const agent = readOptionalString(raw.agent);
  const provider = readOptionalString(raw.provider);
  const model = readOptionalString(raw.model);
  const effort = readOptionalString(raw.effort);
  if (!agent && !provider && !model && !effort) return undefined;
  return {
    ...(agent ? { agent: agent as Agent } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

function parseRecipeOption(raw: unknown): RecipeOption | undefined {
  if (!isRecord(raw)) return undefined;
  const id = readOptionalString(raw.id);
  const name = readOptionalString(raw.name);
  if (!id || !name) return undefined;
  const source =
    raw.source === 'recommended' || raw.source === 'custom' || raw.source === 'official'
      ? raw.source
      : 'official';
  const lead = parseSlotSummary(raw.lead);
  const worker = parseSlotSummary(raw.worker);
  const trustDomain = parseTrustDomain(raw.trustDomain);
  return {
    id,
    name,
    source,
    ...(lead ? { lead } : {}),
    ...(worker ? { worker } : {}),
    ...(trustDomain ? { trustDomain } : {}),
  };
}

function parseRecipeFooterPayload(
  payload: Readonly<Record<string, unknown>> | undefined,
): ParsedRecipeFooterPayload {
  if (!payload) return { recipes: [] };
  const recipes: RecipeOption[] = [];
  if (Array.isArray(payload.recipes)) {
    for (const item of payload.recipes) {
      const parsed = parseRecipeOption(item);
      if (parsed) recipes.push(parsed);
    }
  }
  const rawCallback = payload.onLinkedRecipeChange;
  const onLinkedRecipeChange =
    typeof rawCallback === 'function'
      ? (recipeId: string | undefined) => {
          (rawCallback as (id: string | undefined) => void)(recipeId);
        }
      : undefined;
  return {
    activeRecipeId: readOptionalString(payload.activeRecipeId),
    activeRecipeName: readOptionalString(payload.activeRecipeName),
    activeLead: parseSlotSummary(payload.activeLead),
    activeWorker: parseSlotSummary(payload.activeWorker),
    recipes,
    ...(onLinkedRecipeChange ? { onLinkedRecipeChange } : {}),
  };
}

function toStandbySlot(
  slot?: RecipeSlotSummary,
  trustDomain?: TrustDomain,
): StandbyRecipeSlot | undefined {
  if (!slot?.agent) return undefined;
  return {
    agent: slot.agent,
    provider: slot.provider?.trim() || nativeProviderId,
    ...(slot.model ? { model: slot.model } : {}),
    ...(slot.effort ? { effort: slot.effort } : {}),
    ...(trustDomain ? { trustDomain } : {}),
  };
}

export function RecipeStandbyFooter({
  host,
  store,
  ctx,
}: {
  host: PierWebPluginHost;
  store: StandbyWebStore;
  ctx: PierGenericWebSlotContext;
}) {
  const snap = useStandbySnapshot(store);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState('');
  const { isEn } = ctx;
  const parsed = useMemo(() => parseRecipeFooterPayload(ctx.payload), [ctx.payload]);
  const { activeRecipeId, activeRecipeName, activeLead, activeWorker, recipes } = parsed;
  const t = (zh: string, en: string) => (isEn ? en : zh);

  const policy = snap.policy;
  const links = policy?.recipeLinks ?? {};
  const linkedStandbyId = activeRecipeId
    ? (links[activeRecipeId] ??
      (policy?.linkedRecipe?.primaryRecipeId === activeRecipeId
        ? policy.linkedRecipe.standbyRecipeId
        : undefined))
    : policy?.linkedRecipe?.standbyRecipeId;

  useEffect(() => {
    parsed.onLinkedRecipeChange?.(linkedStandbyId || undefined);
  }, [parsed.onLinkedRecipeChange, linkedStandbyId]);

  if (!policy) {
    return null;
  }

  const candidateRecipes = recipes.filter((r) => !activeRecipeId || r.id !== activeRecipeId);

  async function handleSelectStandby(nextStandbyId: string) {
    if (!policy || busy) return;
    setBusy(true);
    setErrorText('');
    try {
      const nextLinks = { ...(policy.recipeLinks ?? {}) };
      if (!nextStandbyId) {
        if (activeRecipeId) delete nextLinks[activeRecipeId];
        await store.savePolicy({
          linkedRecipe: null,
          recipeLinks: nextLinks,
          expectedRevision: policy.revision,
        });
        return;
      }
      const chosen = recipes.find((r) => r.id === nextStandbyId);
      const activeRecipe = activeRecipeId
        ? recipes.find((r) => r.id === activeRecipeId)
        : undefined;
      if (activeRecipeId) {
        nextLinks[activeRecipeId] = nextStandbyId;
      }
      const primaryLead = toStandbySlot(
        activeLead ?? activeRecipe?.lead,
        activeRecipe?.trustDomain,
      );
      const primaryWorker = toStandbySlot(
        activeWorker ?? activeRecipe?.worker,
        activeRecipe?.trustDomain,
      );
      const standbyLead = toStandbySlot(chosen?.lead, chosen?.trustDomain);
      const standbyWorker = toStandbySlot(chosen?.worker, chosen?.trustDomain);
      const linkedRecipe: StandbyLinkedRecipe = {
        ...(activeRecipeId ? { primaryRecipeId: activeRecipeId } : {}),
        ...(activeRecipeName ? { primaryRecipeName: activeRecipeName } : {}),
        ...(primaryLead ? { primaryLead } : {}),
        ...(primaryWorker ? { primaryWorker } : {}),
        standbyRecipeId: nextStandbyId,
        ...(chosen?.name ? { standbyRecipeName: chosen.name } : {}),
        ...(standbyLead ? { standbyLead } : {}),
        ...(standbyWorker ? { standbyWorker } : {}),
      };
      await store.savePolicy({
        linkedRecipe,
        recipeLinks: nextLinks,
        expectedRevision: policy.revision,
      });
    } catch (err) {
      setErrorText(
        err instanceof Error ? err.message : t('保存替补关联失败', 'Failed to link standby recipe'),
      );
      void store.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleEnabled() {
    if (!policy || busy) return;
    setBusy(true);
    setErrorText('');
    try {
      await store.savePolicy({
        enabled: !policy.enabled,
        expectedRevision: policy.revision,
      });
    } catch (err) {
      setErrorText(
        err instanceof Error ? err.message : t('更新自动顶班开关失败', 'Failed to toggle standby'),
      );
      void store.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="pstb-recipe-footer" data-testid="standby-recipe-footer">
      <div className="pstb-recipe-footer-main">
        <label className="pstb-recipe-link-label" htmlFor="pstb-recipe-link-select">
          <span className="pstb-recipe-link-branch" aria-hidden="true">
            ↳
          </span>
          <span>{t('关联替补方案', 'Linked standby recipe')}</span>
        </label>

        <select
          id="pstb-recipe-link-select"
          className="pstb-recipe-link-select"
          data-testid="standby-recipe-link-select"
          aria-label={t('关联替补方案', 'Linked standby recipe')}
          disabled={busy}
          value={linkedStandbyId ?? ''}
          onChange={(e) => void handleSelectStandby(e.target.value)}
        >
          <option value="">{t('未关联（不自动顶班）', 'None (no auto standby)')}</option>
          {candidateRecipes.map((recipe) => {
            const wouldCycle = Boolean(
              activeRecipeId && wouldCreateRecipeCycle(links, activeRecipeId, recipe.id),
            );
            return (
              <option key={recipe.id} value={recipe.id} disabled={wouldCycle}>
                {wouldCycle ? `${recipe.name} (${t('会形成循环', 'cycle')})` : recipe.name}
              </option>
            );
          })}
        </select>

        <div className="pstb-recipe-footer-controls">
          <label className="pstb-recipe-toggle-wrap">
            <span className="pstb-recipe-toggle-text">{t('自动顶班', 'Auto standby')}</span>
            <button
              type="button"
              role="switch"
              className="pstb-switch"
              data-testid="standby-recipe-auto-toggle"
              aria-checked={policy.enabled}
              aria-label={t('自动顶班', 'Auto standby')}
              disabled={busy}
              onClick={() => void handleToggleEnabled()}
            />
          </label>

          <button
            type="button"
            className="pstb-recipe-link-btn"
            data-testid="standby-recipe-temp-switch"
            onClick={() => host.openPluginSettings?.('standby')}
          >
            {t('临时切换 ▸', 'Temporary switch ▸')}
          </button>
        </div>
      </div>

      {errorText && (
        <div className="pstb-feedback is-error" role="alert" data-testid="standby-recipe-error">
          {errorText}
        </div>
      )}
    </div>
  );
}

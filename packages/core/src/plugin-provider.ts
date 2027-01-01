import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  QuotaCapabilities,
  QuotaReadOptions,
} from './quota.ts';
import type {
  Agent,
  ModelServiceTier,
  ProviderCapabilities,
  ProviderProbeResult,
  ProviderProfile,
  ProviderTranslator,
  ProviderWireApi,
  ReplyEffort,
  ReplyModel,
  TrustDomain,
} from './index.ts';
import type { PluginPrincipal } from './plugin-access.ts';

/**
 * Optional read-only call context passed to `ExtensionProviderDefinition` callbacks.
 * Existing zero-argument / legacy callbacks remain 100% compatible.
 */
export interface ProviderExtensionCallContext {
  /** Authenticated caller principal when invoked in a multi-tenant Hub request scope. */
  readonly principal?: PluginPrincipal;
  /** Actual loopback HTTP(S) origin of the local daemon once listening, if available. */
  readonly daemonOrigin?: string;
}

export interface ProviderCatalogModel {
  id: string;
  name?: string;
  aliases?: readonly string[];
  efforts?: readonly ReplyEffort[];
  defaultEffort?: string;
  effortKinds?: ReplyModel['effortKinds'];
  serviceTiers?: readonly ModelServiceTier[];
  defaultServiceTier?: string;
  acceptsImages?: boolean;
}

export interface ExtensionProviderDefinition {
  readonly quotaCapabilities?: QuotaCapabilities;
  quotaScope?(
    sourceBindingId: string,
    ctx?: ProviderExtensionCallContext,
  ): Promise<LocalQuotaScope | undefined>;
  readQuota?(
    options: QuotaReadOptions & { sourceBindingId: string },
    ctx?: ProviderExtensionCallContext,
  ): Promise<LocalQuotaReadResult>;
  id: string;
  label: string;
  wireApi: ProviderWireApi;
  /**
   * Static upstream base URL. May be omitted when `resolveBaseUrl` is supplied
   * (for example, when a plugin derives its loopback endpoint from `ctx.daemonOrigin`).
   */
  baseUrl?: string;
  /**
   * Optional dynamic base URL resolver invoked on demand.
   * When returning a non-empty URL, it overrides static `baseUrl`.
   */
  resolveBaseUrl?(
    ctx?: ProviderExtensionCallContext,
  ): Promise<string | undefined> | string | undefined;
  defaultModel?: string;
  readonly modelTiers?: ProviderProfile['modelTiers'];
  /** Optional fallback model list when upstream does not expose /models. */
  models?: readonly string[];
  publicHeaders?: Readonly<Record<string, string>>;
  agents?: readonly Agent[];
  readonly capabilities?: ProviderCapabilities;
  /** Optional read-only trust domain boundary declared by this provider extension. */
  readonly trustDomain?: TrustDomain;
  /**
   * Declares that credentials, model catalogs, or quota for this provider vary per principal.
   * Caches are strictly partitioned by `principal.id` (and never shared when principal is absent).
   */
  readonly principalScoped?: boolean;
  /** Optional launch-time dynamic credential / routing-header resolver (e.g. SSO, vault, env). */
  resolveCredentials?(
    ctx?: ProviderExtensionCallContext,
  ):
    | Promise<{ apiKey?: string; publicHeaders?: Readonly<Record<string, string>> } | undefined>
    | { apiKey?: string; publicHeaders?: Readonly<Record<string, string>> }
    | undefined;
  /** Optional custom upstream model catalog discovery (defaults to standard GET /models). */
  listModels?(
    options?: { refresh?: boolean },
    ctx?: ProviderExtensionCallContext,
  ): Promise<readonly ProviderCatalogModel[]>;
  /** Optional custom connectivity/auth probe. */
  probe?(ctx?: ProviderExtensionCallContext): Promise<ProviderProbeResult>;
}

export interface ProviderRecommendedRecipeSlot {
  readonly useLocalNativeLead?: boolean;
  readonly agent?: Agent;
  readonly provider?: string;
  readonly model?: string;
  readonly modelTier?: 'flagship' | 'balanced' | 'fast';
  readonly effort?: string;
}

export interface ProviderRecommendedRecipe {
  readonly id: string;
  readonly name: string | { readonly zh: string; readonly en: string };
  readonly description?: string | { readonly zh: string; readonly en: string };
  readonly lead: ProviderRecommendedRecipeSlot;
  readonly worker: ProviderRecommendedRecipeSlot;
  readonly order?: number;
}

export interface ProviderQuotaSummary {
  readonly label: string | { readonly zh: string; readonly en: string };
  readonly tone?: 'normal' | 'warning' | 'danger';
  readonly resetsAt?: string;
  readonly detailUrl?: string;
}

export interface ProviderExtensionQuickConfigMeta {
  readonly label: string | { readonly zh: string; readonly en: string };
  readonly settingsPluginId?: string;
  readonly settingsViewId?: string;
  readonly recommendedRecipes?: readonly ProviderRecommendedRecipe[];
  readQuotaSummary?(
    ctx?: ProviderExtensionCallContext,
  ): Promise<ProviderQuotaSummary | undefined> | ProviderQuotaSummary | undefined;
}

export interface ProviderExtensionRecommendationGroup {
  readonly extensionId: string;
  readonly label: string | { readonly zh: string; readonly en: string };
  readonly providerIds: readonly string[];
  readonly settingsPluginId?: string;
  readonly settingsViewId?: string;
  readonly recommendedRecipes: readonly ProviderRecommendedRecipe[];
  readonly quotaSummary?: ProviderQuotaSummary;
}

export interface ProviderExtensionContribution {
  providers?: readonly ExtensionProviderDefinition[];
  translators?: readonly ProviderTranslator[];
  readonly quickConfig?: ProviderExtensionQuickConfigMeta;
  close?(): Promise<void> | void;
}

/**
 * Dynamic provider extension contribution registered in-memory by a `PierPlugin`
 * through `host.registerProviderExtension(contribution)`.
 */
export interface PluginProviderExtensionContribution extends ProviderExtensionContribution {
  /** Optional sub-identifier distinguishing multiple registrations from the same plugin. */
  readonly id?: string;
}

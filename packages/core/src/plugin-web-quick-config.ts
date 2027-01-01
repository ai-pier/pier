import type { Agent, TrustDomain } from './index.ts';
import type {
  PierHostViewTarget,
  PierSidePaneCleanup,
  PierWebSlot,
  PierWebSlotContexts,
  PierWebState,
  PluginExecutionPickerHandle,
  PluginExecutionPickerOptions,
} from './plugin-web.ts';

type PierWebContainer = InstanceType<typeof globalThis.HTMLElement>;

export interface PierWebSlotMountHandle<C> {
  update(context: C): void;
  dispose(): void;
}

export interface CollaborationRecipeSlotSummary {
  readonly agent?: Agent;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
}

export interface CollaborationRecipeOption {
  readonly id: string;
  readonly name: string;
  readonly source: 'recommended' | 'custom' | 'official';
  readonly lead?: CollaborationRecipeSlotSummary;
  readonly worker?: CollaborationRecipeSlotSummary;
  readonly trustDomain?: TrustDomain;
}

export interface PierQuickConfigSectionContext {
  readonly isEn: boolean;
  readonly locale: 'zh' | 'en';
  readonly theme: 'light' | 'dark';
  readonly isActive: boolean;
  readonly devices: PierWebState['devices'];
  openView(view: PierHostViewTarget): void;
  openWorkspaceView(viewId: string): void;
  openPluginSettings(pluginId: string): void;
  mountExecutionPicker?(
    container: PierWebContainer,
    options: PluginExecutionPickerOptions,
  ): PluginExecutionPickerHandle;
  /** Mounts registered plugin slot contributions (e.g. `collaboration-recipe.footer`) inside a plugin-owned container, reacting automatically to plugin load/unload. */
  mountSlot?<K extends PierWebSlot>(
    name: K,
    container: PierWebContainer,
    context: PierWebSlotContexts[K],
  ): PierWebSlotMountHandle<PierWebSlotContexts[K]>;
}

export interface PierQuickConfigBannerContext {
  isEn: boolean;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  isActive: boolean;
  openView(view: PierHostViewTarget): void;
  openWorkspaceView(viewId: string): void;
  openPluginSettings(pluginId: string): void;
}

export interface PierCollaborationRecipeFooterContext {
  isEn: boolean;
  locale: 'zh' | 'en';
  theme: 'light' | 'dark';
  activeRecipeId?: string;
  activeRecipeName?: string;
  activeLead?: CollaborationRecipeSlotSummary;
  activeWorker?: CollaborationRecipeSlotSummary;
  recipes: readonly CollaborationRecipeOption[];
  onLinkedStandbyChange?: (standbyRecipeId: string | undefined) => void;
}

export interface PierQuickConfigSectionRegistration {
  readonly id: string;
  readonly title: string | { readonly zh: string; readonly en: string };
  readonly summary?: string | { readonly zh: string; readonly en: string };
  readonly icon?: string;
  /** Lower renders first. Core native New-Session-Defaults sits at 100; primary collaboration plugins at 200; other plugins 300+. */
  readonly order?: number;
  readonly defaultCollapsed?: boolean;
  readonly onOpenFullSettings?: (ctx: PierQuickConfigSectionContext) => void;
  readonly isVisible?: () => boolean;
  mount(
    container: PierWebContainer,
    ctx: PierQuickConfigSectionContext,
  ):
    | PierSidePaneCleanup
    | void
    | { update?(ctx: PierQuickConfigSectionContext): void; dispose?(): void };
}

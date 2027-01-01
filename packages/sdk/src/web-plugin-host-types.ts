import type { Session } from '@ai-pier/core';
import type {
  HostSessionMountHandle,
  HostSessionMountOptions,
  PierComposerContextPayload,
  PierCoordinatorAssistRequest,
  PierCoordinatorAssistResult,
  PierRegisteredCommand,
  PierSidePaneVisibilityContext,
  PierWebPluginHost,
  PierWebSdkClient,
} from '@ai-pier/core/plugin';
import type { PierClient, SharedEventStream } from './index.ts';
import type {
  PierWebPluginFailure,
  RegisteredQuickConfigSection,
  RegisteredSidePaneTab,
  RegisteredWebSlot,
  RegisteredWorkspaceView,
} from './web-plugin-registry.ts';
import type { LoadableWebPluginModule } from './web-plugin-loader.ts';

export interface PierWebPluginClient extends Pick<
  PierClient,
  'baseUrl' | 'plugins' | 'requestJson' | 'readArtifact'
> {
  withBaseUrl(baseUrl: string): PierWebPluginClient;
  /** Optional factory creating a full authenticated SDK client reusing the host transport. */
  createSdkClient?(): PierWebSdkClient;
}

export type PierWebPluginActions = Partial<
  Pick<
    PierWebPluginHost,
    | 'selectSession'
    | 'previewSession'
    | 'openNewSession'
    | 'refreshCatalog'
    | 'openSidePaneTab'
    | 'openWorkspaceView'
    | 'openPlugins'
    | 'openView'
    | 'openPluginSettings'
    | 'getState'
    | 'subscribe'
  >
> & {
  appendComposerContext?(payload: PierComposerContextPayload): void | Promise<void>;
  mountHostSession?(
    options: HostSessionMountOptions,
    context?: { pluginId: string },
  ): HostSessionMountHandle;
  configureWithCoordinator?(
    request: PierCoordinatorAssistRequest,
    context: {
      resolveCoordinatorCandidates(request: PierCoordinatorAssistRequest): readonly string[];
      filterCoordinatorCandidate(session: Session): boolean;
    },
  ): PierCoordinatorAssistResult | Promise<PierCoordinatorAssistResult>;
};

export interface BuiltinWebPlugin {
  id: string;
  register(host: PierWebPluginHost): ((() => void) | void) | Promise<(() => void) | void>;
}

export interface PierWebPluginHostOptions {
  baseUrl?: string;
  eventStream?: Pick<SharedEventStream, 'subscribe'>;
  allowPlugins?: readonly string[];
  denyPlugins?: readonly string[];
  builtinPlugins?: readonly BuiltinWebPlugin[];
  actions?: PierWebPluginActions;
  /** Optional initial active workspace view key (e.g. from `?view=<plugin>:<view>`). */
  initialView?: string;
  /** Optional module loader override for deterministic unit testing. */
  loadRemoteModule?: (entryUrl: string) => Promise<LoadableWebPluginModule>;
  /** For framework render phases. Call start() on mount. */
  autoStart?: boolean;
}

export interface PierWebPluginSnapshot {
  version: number;
  /** Increments only on plugin load/failure/invalidation, not host state-only publishes. */
  pluginVersion?: number;
  pluginIds: readonly string[];
  failures: readonly PierWebPluginFailure[];
  slots: readonly RegisteredWebSlot[];
  sidePaneTabs: readonly RegisteredSidePaneTab[];
  workspaceViews: readonly RegisteredWorkspaceView[];
  quickConfigSections: readonly RegisteredQuickConfigSection[];
  commands: readonly PierRegisteredCommand[];
  openTabIds: readonly string[];
  activeTabId?: string;
  sidePaneContext?: PierSidePaneVisibilityContext;
}

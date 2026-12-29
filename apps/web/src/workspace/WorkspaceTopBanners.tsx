import { Suspense } from 'react';
import type { DeviceMaintenance } from '@ai-pier/core';
import type { PierClient } from '@ai-pier/sdk';
import { AppErrorBoundary } from '../AppErrorBoundary.tsx';
import { AutoUpdateCountdownBanner } from '../AutoUpdateCountdownBanner.tsx';
import { ConnectionBanner } from '../ConnectionBanner.tsx';
import { WebUpdateBanner } from '../WebUpdateBanner.tsx';
import { WorkspacePermissionPromptBanner } from '../WorkspacePermissionPromptBanner.tsx';
import type { DemoSource } from '../SessionThreadPane.tsx';
import type { useWorkspacePermissionDefault } from '../useWorkspacePermissionDefault.ts';
import { ShowcaseGuide } from './lazy-views.ts';
import type { ShowcaseStepSpec } from '../docs-site/showcase/showcase-scenarios.ts';

export function WorkspaceTopBanners({
  api,
  demo,
  confirmedAdmin,
  showPermissionPrompt,
  view,
  selected,
  disconnected,
  bannerKind,
  repeatedFailure,
  authorizationFailed,
  maintenance,
  onRetry,
  workspacePermission,
  onOpenSettings,
  activeShowcaseStepOverride,
  onSelectShowcaseStep,
  onOpenProtocol,
}: {
  api: PierClient;
  demo?: DemoSource;
  confirmedAdmin: boolean;
  showPermissionPrompt: boolean;
  view: string;
  selected?: string;
  disconnected: boolean;
  bannerKind?: Parameters<typeof ConnectionBanner>[0]['kind'];
  repeatedFailure: boolean;
  authorizationFailed: boolean;
  maintenance?: DeviceMaintenance;
  onRetry(): void;
  workspacePermission: ReturnType<typeof useWorkspacePermissionDefault>;
  onOpenSettings(): void;
  activeShowcaseStepOverride?: ShowcaseStepSpec['id'];
  onSelectShowcaseStep(step: ShowcaseStepSpec): void;
  onOpenProtocol(): void;
}) {
  return (
    <>
      <WebUpdateBanner api={api} disconnected={disconnected} disabled={Boolean(demo)} />
      {bannerKind && (
        <ConnectionBanner
          kind={bannerKind}
          certificateClient={!demo && repeatedFailure ? api : undefined}
          authorizationFailed={authorizationFailed}
          maintenance={maintenance}
          onRetry={bannerKind === 'maintenance' ? undefined : onRetry}
        />
      )}
      {!demo && confirmedAdmin && <AutoUpdateCountdownBanner api={api} />}
      {showPermissionPrompt && (
        <WorkspacePermissionPromptBanner
          workspacePermission={workspacePermission}
          onOpenSettings={onOpenSettings}
        />
      )}
      {demo && view !== 'settings' && (
        <AppErrorBoundary variant="inline" section="showcase-guide" resetKey={view}>
          <Suspense fallback={null}>
            <ShowcaseGuide
              view={view}
              selectedSessionId={selected}
              activeStepOverride={view === 'console' ? activeShowcaseStepOverride : undefined}
              onSelectStep={onSelectShowcaseStep}
              onOpenProtocol={onOpenProtocol}
            />
          </Suspense>
        </AppErrorBoundary>
      )}
    </>
  );
}

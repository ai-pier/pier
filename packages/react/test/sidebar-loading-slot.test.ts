import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const rootDir = resolve(import.meta.dirname, '../../..');

test('PierSessionSidebar forwards loading to sidebar.top and Matters renders loading placeholder instead of empty states', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-sidebar-loading-slot-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const outFile = join(workDir, 'sidebar-loading-harness.mjs');
  const contents = `
    import { renderToStaticMarkup } from 'react-dom/server';
    import type { PierWebPluginHost, PierWebState } from '@ai-pier/core/plugin';
    import type { MatterWorkspaceSnapshot } from '../../plugins/matters/src/model.ts';
    import type { MattersClient } from '../../plugins/matters/src/client.ts';
    import { SidebarTree, type SidebarProps } from '../../plugins/matters/src/web/SidebarTree.tsx';
    import { CoordinatorsByMatterList } from '../../plugins/matters/src/web/CoordinatorsByMatterList.tsx';
    import { ParallelMatterTree } from '../../plugins/matters/src/web/ParallelMatterTree.tsx';
    import { COORDINATORS_SCOPE, STANDALONE_SCOPE, model } from '../../plugins/matters/src/web/sidebar-model.ts';
    import { createSidebarScope } from '../../plugins/matters/src/web/sidebar-scope.ts';
    import { createSessionActions } from '../../plugins/matters/src/web/session-actions.ts';

    const now = '2026-12-29T00:00:00.000Z';
    const policy = { defaultMaxAutoRounds: 5, autoWakeSupervisors: true };
    const workspace: MatterWorkspaceSnapshot = {
      enabled: true,
      revision: 1,
      matters: [
        {
          id: 'm-chat',
          title: 'Channel Hub',
          summary: '',
          status: 'active',
          parentId: null,
          policy,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'm-parent',
          title: 'Parent Only Container',
          summary: '',
          status: 'active',
          parentId: null,
          policy,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'm-child',
          title: 'Nested Sub Matter',
          summary: '',
          status: 'active',
          parentId: 'm-parent',
          policy,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'm-leaf',
          title: 'Nested Leaf Matter',
          summary: '',
          status: 'active',
          parentId: 'm-child',
          policy,
          createdAt: now,
          updatedAt: now,
        },
      ],
      bindings: [
        {
          sessionId: 's-chat-lead',
          matterId: 'm-chat',
          role: 'coordinator',
          contextMode: 'collaborate',
          workState: 'active',
          joinedAt: now,
          updatedAt: now,
        },
        {
          sessionId: 's-nested-lead',
          matterId: 'm-leaf',
          role: 'coordinator',
          contextMode: 'collaborate',
          workState: 'active',
          joinedAt: now,
          updatedAt: now,
        },
      ],
      delegations: [],
      memoryCounts: {},
    };

    function createHost(sessions: PierWebState['sessions']): PierWebPluginHost {
      const state: PierWebState = {
        sessions,
        devices: [],
        runtimes: [],
      };
      return {
        getState: () => state,
        subscribe: () => () => {},
        selectSession: () => {},
        openNewSession: () => {},
        refreshCatalog: () => {},
        invalidate: () => {},
        invalidateSidePaneTabs: () => {},
        request: async () => ({}) as never,
        registerSlot: () => () => {},
        registerSidePaneTab: () => () => {},
        openSidePaneTab: () => {},
        registerWorkspaceView: () => () => {},
        openWorkspaceView: () => {},
        appendComposerContext: async () => {},
        registerCommand: () => () => {},
        getRegisteredCommands: () => [],
        registerBubbleTransformer: () => () => {},
        registerMentionRanker: () => () => {},
        registerSidebarPartitioner: () => () => {},
        registerSidebarSessionMenuProvider: () => () => {},
        registerMessageActionProvider: () => () => {},
      };
    }

    function renderTree(opts: { loading: boolean; isEn: boolean; scopeTarget: string }) {
      const host = createHost([]);
      const scope = createSidebarScope(host, () => workspace, () => {});
      scope.setScope(opts.scopeTarget, '');
      const actions = createSessionActions({
        client: {} as MattersClient,
        getWorkspace: () => workspace,
        refreshWorkspaceNow: async () => {},
        clearActionError: () => {},
        showActionError: () => {},
        openPromoteModal: () => {},
        quickPromote: async () => {},
        isQuickPromoting: () => false,
        onStateChange: () => {},
      });
      const props: SidebarProps = {
        workspace,
        host,
        client: {} as MattersClient,
        scope,
        actions,
        open: () => {},
        create: () => {},
        openImportGroups: () => {},
        openDirectory: () => {},
        openGlobalMemory: () => {},
        createSession: () => {},
        refreshWorkspaceNow: async () => {},
        reorderMatters: async () => {},
        sessions: [],
        scopedSessions: [],
        selectedSessionId: undefined,
        search: '',
        triage: 'all',
        hasActiveFilter: false,
        loading: opts.loading,
        isEn: opts.isEn,
        grouped: false,
        dismissible: new Set(),
        dismiss: () => {},
        mountSessionRow: () => ({ update: () => {}, dispose: () => {} }),
      };
      const html = renderToStaticMarkup(<SidebarTree {...props} />);
      scope.dispose();
      return html;
    }

    export function renderSamples() {
      const m = model(workspace);
      return {
        focusedLoadingZh: renderTree({ loading: true, isEn: false, scopeTarget: 'm-chat' }),
        focusedLoadingEn: renderTree({ loading: true, isEn: true, scopeTarget: 'm-chat' }),
        focusedEmptyZh: renderTree({ loading: false, isEn: false, scopeTarget: 'm-chat' }),
        nestedParentLoadingZh: renderTree({ loading: true, isEn: false, scopeTarget: 'm-parent' }),
        nestedParentLoadedEmptyZh: renderTree({
          loading: false,
          isEn: false,
          scopeTarget: 'm-parent',
        }),
        coordinatorsLoadingZh: renderTree({
          loading: true,
          isEn: false,
          scopeTarget: COORDINATORS_SCOPE,
        }),
        coordinatorsEmptyZh: renderTree({
          loading: false,
          isEn: false,
          scopeTarget: COORDINATORS_SCOPE,
        }),
        standaloneLoadingZh: renderTree({
          loading: true,
          isEn: false,
          scopeTarget: STANDALONE_SCOPE,
        }),
        standaloneEmptyZh: renderTree({
          loading: false,
          isEn: false,
          scopeTarget: STANDALONE_SCOPE,
        }),
        coordListLoadingEn: renderToStaticMarkup(
          <CoordinatorsByMatterList
            entries={[]}
            unboundLeads={[]}
            matterModel={m}
            isEn
            loading
            onMarkCoordinatorRead={() => {}}
            renderSessionItem={() => null}
          />,
        ),
        coordListEmptyEn: renderToStaticMarkup(
          <CoordinatorsByMatterList
            entries={[]}
            unboundLeads={[]}
            matterModel={m}
            isEn
            loading={false}
            onMarkCoordinatorRead={() => {}}
            renderSessionItem={() => null}
          />,
        ),
        parallelLoadingZh: renderToStaticMarkup(
          <ParallelMatterTree
            matterModel={m}
            rootMatters={m.childrenByParent.get('__root__') ?? []}
            allById={new Map()}
            filteredById={new Map()}
            standaloneSessions={[]}
            coordReadAt={{}}
            isEn={false}
            catalogLoading
            revealRequest={null}
            open={() => {}}
            createSession={() => {}}
            archiveMatter={async () => false}
            markCoordinatorRead={() => {}}
            onOpenStandalone={() => {}}
            renderSessionItem={() => null}
          />,
        ),
        parallelEmptyZh: renderToStaticMarkup(
          <ParallelMatterTree
            matterModel={m}
            rootMatters={m.childrenByParent.get('__root__') ?? []}
            allById={new Map()}
            filteredById={new Map()}
            standaloneSessions={[]}
            coordReadAt={{}}
            isEn={false}
            catalogLoading={false}
            revealRequest={null}
            open={() => {}}
            createSession={() => {}}
            archiveMatter={async () => false}
            markCoordinatorRead={() => {}}
            onOpenStandalone={() => {}}
            renderSessionItem={() => null}
          />,
        ),
      };
    }
  `;

  await build({
    stdin: {
      contents,
      resolveDir: join(rootDir, 'plugins/matters'),
      loader: 'tsx',
      sourcefile: 'sidebar-loading-harness.tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
    outfile: outFile,
  });

  const mod = (await import(pathToFileURL(outFile).href)) as {
    renderSamples: () => Record<string, string>;
  };
  const samples = mod.renderSamples();

  // Focused matter loading: shows loading skeleton, NEVER false empty state.
  assert.match(samples.focusedLoadingZh, /data-testid="matter-sessions-loading"/);
  assert.match(samples.focusedLoadingZh, /正在加载会话…/);
  assert.doesNotMatch(samples.focusedLoadingZh, /暂无会话/);

  assert.match(samples.focusedLoadingEn, /data-testid="matter-sessions-loading"/);
  assert.match(samples.focusedLoadingEn, /Loading sessions…/);
  assert.doesNotMatch(samples.focusedLoadingEn, /No sessions yet/);

  // Focused matter after loading finishes: normal empty state resumes.
  assert.doesNotMatch(samples.focusedEmptyZh, /data-testid="matter-sessions-loading"/);
  assert.match(samples.focusedEmptyZh, /暂无会话/);

  // Nested sub-matter parent (0 direct bindings, child holds bindings): shows loading placeholder and hides misleading 0 count.
  assert.match(samples.nestedParentLoadingZh, /data-testid="matter-sessions-loading"/);
  assert.doesNotMatch(samples.nestedParentLoadingZh, /class="matter-node-count">0<\/span>/);
  assert.doesNotMatch(samples.nestedParentLoadedEmptyZh, /data-testid="matter-sessions-loading"/);
  assert.match(samples.nestedParentLoadedEmptyZh, /class="matter-node-count">0<\/span>/);

  // Coordinators view loading vs empty.
  assert.match(samples.coordinatorsLoadingZh, /data-testid="matter-sessions-loading"/);
  assert.doesNotMatch(samples.coordinatorsLoadingZh, /暂无主控会话/);
  assert.doesNotMatch(samples.coordinatorsEmptyZh, /data-testid="matter-sessions-loading"/);
  assert.match(samples.coordinatorsEmptyZh, /暂无主控会话/);

  // Standalone scope loading vs empty.
  assert.match(samples.standaloneLoadingZh, /data-testid="matter-sessions-loading"/);
  assert.doesNotMatch(samples.standaloneLoadingZh, /当前没有未归属事项的独立会话/);
  assert.doesNotMatch(samples.standaloneEmptyZh, /data-testid="matter-sessions-loading"/);
  assert.match(samples.standaloneEmptyZh, /当前没有未归属事项的独立会话/);

  // Direct CoordinatorsByMatterList loading vs empty.
  assert.match(samples.coordListLoadingEn, /data-testid="matter-sessions-loading"/);
  assert.doesNotMatch(samples.coordListLoadingEn, /No active coordinator sessions yet/);
  assert.doesNotMatch(samples.coordListEmptyEn, /data-testid="matter-sessions-loading"/);
  assert.match(samples.coordListEmptyEn, /No active coordinator sessions yet/);

  // ParallelMatterTree expanded root + 3-level nested Mid (only Leaf bound) loading vs empty.
  assert.match(samples.parallelLoadingZh, /data-testid="matter-sessions-loading"/);
  assert.match(samples.parallelLoadingZh, /正在加载会话…/);
  assert.doesNotMatch(samples.parallelLoadingZh, /暂无会话/);
  assert.match(
    samples.parallelLoadingZh,
    /data-parallel-matter-id="m-parent"[\s\S]*?data-testid="matter-sessions-loading"/,
  );
  assert.doesNotMatch(samples.parallelEmptyZh, /data-testid="matter-sessions-loading"/);
  assert.match(samples.parallelEmptyZh, /暂无会话/);
});

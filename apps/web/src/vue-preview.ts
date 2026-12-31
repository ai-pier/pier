import {
  computed,
  createApp,
  defineComponent,
  h,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
  type PropType,
} from 'vue';
import { QueryClient, VueQueryPlugin, useQuery, useQueryClient } from '@tanstack/vue-query';
import { PierClient } from '@ai-pier/sdk';
import {
  createPierHistoryView,
  createPierLifecycle,
  isPierAccessDenied,
  visiblePierData,
} from '@ai-pier/sdk/lifecycle';
import { MessageFlow, PlanDock, RunningBar } from '@ai-pier/vue';
import { historyLimits, type ToolBodyRef } from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { pierCacheScope } from './pier-cache.ts';
import {
  agentName,
  appBase,
  clearAccessToken,
  isDeviceOffline,
  onNavigate,
  problem,
  readToken,
  sessionInUrl,
  storeToken,
} from './environment.ts';
import {
  authApiBaseUrl,
  createTokenRefreshHandler,
  refreshWebSession,
  subscribeAuthChannel,
} from './auth-session.ts';
import { createTranscriptAutoLoadGuard, nearTranscriptEnd } from './transcript-viewport.ts';

function header(title: string, sessionId?: string, source?: string) {
  const base = appBase();
  const href = sessionId ? base + '#' + new URLSearchParams({ session: sessionId }) : base;
  return h('header', { class: 'vue-preview-header' }, [
    h('div', [
      h('small', { class: 'vue-preview-source' }, source ? source + ' · Vue' : 'Pier · Vue'),
      h('h1', title),
    ]),
    h(
      'a',
      { class: 'vue-preview-workspace', href },
      sessionId ? '前往工作区续聊' : '打开完整工作区',
    ),
  ]);
}
function notice(text: string, role = 'status') {
  return h('p', { class: 'vue-preview-notice', role }, text);
}

const Session = defineComponent({
  props: {
    api: { type: Object as PropType<PierClient>, required: true },
    id: { type: String, required: true },
  },
  setup({ api, id }) {
    // This component is keyed by the scoped session ID and remounts on credential changes.
    const cache = useQueryClient();
    const lifecycle = createPierLifecycle(api, cache, { scope: pierCacheScope });
    const options = { recentTurns: historyLimits.recentTurns, toolBodies: 'on-demand' } as const;
    const detail = useQuery(lifecycle.detailOptions(id, options));
    const live = useQuery({
      ...lifecycle.liveOptions(id),
      enabled: computed(
        () => !!detail.data.value?.liveVersion && !isPierAccessDenied(detail.error.value),
      ),
    });
    const head = computed(() =>
      isPierAccessDenied(live.error.value)
        ? undefined
        : visiblePierData(detail.data.value, detail.error.value),
    );
    const history = createPierHistoryView(
      (sessionId, request) =>
        cache.fetchQuery({ ...lifecycle.historyOptions(sessionId, request), staleTime: 0 }),
      { turns: options.recentTurns, toolBodies: options.toolBodies },
    );
    const historySnapshot = shallowRef(history.getSnapshot());
    onBeforeUnmount(
      history.subscribe(() => {
        historySnapshot.value = history.getSnapshot();
      }),
    );
    watch(head, history.replaceHead, { immediate: true, flush: 'sync' });
    const transcript = computed(() => {
      const data = head.value,
        page = historySnapshot.value.page;
      return (
        data &&
        page &&
        applyLiveConversation(
          { ...data, messages: page.messages, turns: page.turns },
          live.data.value,
        )
      );
    });
    const toolBodyLoader = {
      readToolBody: (sessionId: string, ref: ToolBodyRef) =>
        cache.fetchQuery(lifecycle.toolBodyOptions(sessionId, ref)),
    };
    const offline = ref(false);
    const unsubscribe = lifecycle.watch({
      session: id,
      onConnection: ({ state }) => {
        offline.value = state === 'reconnecting' || state === 'closed';
      },
    });
    onBeforeUnmount(unsubscribe);

    const viewport = shallowRef<HTMLElement>();
    const reading = shallowRef<HTMLElement>();
    const following = ref(true);
    const scrollable = ref(false);
    const guard = createTranscriptAutoLoadGuard();
    onBeforeUnmount(() => guard.dispose());

    let prevFirstMessageId: string | undefined;
    let prevMessageCount = 0;

    function isDeviceCurrentlyOffline() {
      return isDeviceOffline(detail.error.value) || isDeviceOffline(live.error.value);
    }

    function updateIndicators(nextScrollable: boolean) {
      if (scrollable.value !== nextScrollable) scrollable.value = nextScrollable;
      const el = viewport.value;
      const nextFollow = !el || !nextScrollable || guard.isFollowing() || nearTranscriptEnd(el);
      if (following.value !== nextFollow) following.value = nextFollow;
    }

    function syncLayout() {
      const messages = transcript.value?.messages ?? [];
      const firstId = messages[0]?.id;
      const contentPrepended =
        prevFirstMessageId !== undefined &&
        firstId !== undefined &&
        firstId !== prevFirstMessageId &&
        messages.length > prevMessageCount;
      prevFirstMessageId = firstId;
      prevMessageCount = messages.length;

      const nextScrollable = guard.syncLayout(viewport.value ?? null, {
        loading: historySnapshot.value.loadingEarlier,
        hasError: Boolean(historySnapshot.value.error),
        hasMessages: messages.length > 0,
        contentPrepended,
      });
      updateIndicators(nextScrollable);
    }

    watch(
      [
        transcript,
        () => Boolean(historySnapshot.value.page?.history?.before),
        () => historySnapshot.value.loadingEarlier,
        () => historySnapshot.value.error,
      ],
      syncLayout,
      { flush: 'post' },
    );
    watch(
      [viewport, reading],
      ([element, content], _, onCleanup) => {
        if (!element || !content) return;
        const observer = new ResizeObserver(() => {
          const nextScrollable = guard.syncResize(
            viewport.value ?? null,
            Boolean(transcript.value?.messages.length),
          );
          updateIndicators(nextScrollable);
        });
        observer.observe(element);
        observer.observe(content);
        onCleanup(() => observer.disconnect());
        syncLayout();
      },
      { flush: 'post' },
    );

    function currentAutoLoadContext() {
      const { page, loadingEarlier, error: historyError } = historySnapshot.value;
      return {
        hasEarlier: !isDeviceCurrentlyOffline() && Boolean(page?.history?.before),
        loading: loadingEarlier,
        hasError: Boolean(historyError),
        hasMessages: Boolean(transcript.value?.messages.length),
      };
    }

    function triggerEarlier(manual: boolean) {
      if (isDeviceCurrentlyOffline() || !historySnapshot.value.page?.history?.before) return;
      if (historySnapshot.value.loadingEarlier) return;
      if (manual) {
        guard.prepareManualLoad(viewport.value ?? null);
      }
      void history.loadEarlier();
    }

    function scrolled() {
      if (!viewport.value) return;
      const result = guard.handleScroll(viewport.value, currentAutoLoadContext());
      scrollable.value = result.scrollable;
      following.value = !result.scrollable || result.follow;
      if (result.shouldLoad) triggerEarlier(false);
    }

    function wheeled(event: WheelEvent) {
      if (!viewport.value) return;
      if (guard.handleWheel(viewport.value, event.deltaY, currentAutoLoadContext())) {
        triggerEarlier(false);
      }
    }

    return () => {
      const err = detail.error.value ?? live.error.value;
      const data = transcript.value;
      const session = data?.session;
      const deviceOffline = isDeviceCurrentlyOffline();
      const { page, loadingEarlier, error: historyError } = historySnapshot.value;
      const hasEarlier = !deviceOffline && Boolean(page?.history?.before);
      const historyErrorText = historyError ? problem(historyError) : '';
      return h('main', { class: 'vue-preview vue-preview--session' }, [
        header(
          session?.title || '会话详情',
          session?.id,
          session && agentName(session.agent, session.agentLabel),
        ),
        err && !deviceOffline && notice(problem(err), 'alert'),
        deviceOffline &&
          notice(
            data ? '原设备已离线，当前显示已读取的会话记录。' : '原设备已离线，连接后可读取会话。',
          ),
        offline.value && data && notice('事件连接已断开，当前显示上次读取的状态。'),
        data && session
          ? [
              h(
                'section',
                {
                  class: 'vue-preview-body',
                  'aria-label': '会话记录',
                  'data-testid': 'vue-preview-transcript',
                  ref: viewport,
                  onScroll: scrolled,
                  onWheel: wheeled,
                },
                [
                  h('div', { class: 'vue-preview-reading', ref: reading }, [
                    hasEarlier
                      ? h(
                          'div',
                          {
                            class: 'vue-preview-history-bar',
                            'data-testid': 'transcript-history',
                            'data-state': loadingEarlier
                              ? 'loading'
                              : historyErrorText
                                ? 'error'
                                : scrollable.value
                                  ? 'auto'
                                  : 'manual',
                          },
                          loadingEarlier
                            ? [
                                h(
                                  'div',
                                  {
                                    class: 'vue-preview-history-status',
                                    role: 'status',
                                    'aria-live': 'polite',
                                  },
                                  [
                                    h('span', {
                                      class: 'vue-preview-history-spinner',
                                      'aria-hidden': 'true',
                                    }),
                                    h('span', '正在读取更早的消息…'),
                                  ],
                                ),
                              ]
                            : historyErrorText
                              ? [
                                  h('div', { class: 'vue-preview-history-error', role: 'alert' }, [
                                    h('span', historyErrorText),
                                    h(
                                      'button',
                                      {
                                        type: 'button',
                                        class: 'vue-preview-history-retry',
                                        'data-testid': 'transcript-history-retry',
                                        onClick: () => triggerEarlier(true),
                                      },
                                      '重试',
                                    ),
                                  ]),
                                ]
                              : !scrollable.value
                                ? [
                                    h(
                                      'button',
                                      {
                                        type: 'button',
                                        class: 'vue-preview-history is-fallback',
                                        'data-testid': 'transcript-history-trigger',
                                        onClick: () => triggerEarlier(true),
                                      },
                                      '查看更早的消息',
                                    ),
                                  ]
                                : [
                                    h(
                                      'button',
                                      {
                                        type: 'button',
                                        class: 'vue-preview-history is-subtle',
                                        'data-testid': 'transcript-history-trigger',
                                        onClick: () => triggerEarlier(true),
                                      },
                                      '向上滚动加载更早消息',
                                    ),
                                  ],
                        )
                      : null,
                    data.messages.length || data.pendingOutputs?.length
                      ? h(MessageFlow, {
                          sessionId: session.id,
                          agent: session.agent,
                          messages: data.messages,
                          turns: data.turns,
                          pendingOutputs: data.pendingOutputs,
                          active: !deviceOffline && session.activity.state === 'running',
                          hideClock: !deviceOffline && session.activity.state === 'running',
                          client: api,
                          toolBodyLoader,
                        })
                      : notice('这段会话暂无消息。'),
                  ]),
                ],
              ),
              h('div', { class: 'vue-preview-controls' }, [
                following.value ||
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'vue-preview-history',
                      onClick: () => {
                        guard.jumpToLatest(viewport.value ?? null);
                        following.value = true;
                      },
                    },
                    '回到最新消息',
                  ),
                !deviceOffline &&
                  h(PlanDock, {
                    latestPlan: data.latestPlan,
                    sessionId: session.id,
                    messages: data.messages,
                    turns: data.turns,
                    active: session.activity.state === 'running',
                  }),
                !deviceOffline && h(RunningBar, { activity: session.activity, turns: data.turns }),
              ]),
            ]
          : !err && notice('正在读取会话…'),
      ]);
    };
  },
});

type VueAuthPhase = 'restoring' | 'authenticated' | 'unauthenticated' | 'error';

const selected = shallowRef('');
const authPhase = shallowRef<VueAuthPhase>('restoring');
const authError = shallowRef('');
const apiClient = shallowRef<PierClient | undefined>(undefined);
let token: string | undefined;
let app: ReturnType<typeof createApp> | undefined;
let cache: QueryClient | undefined;
let refreshController: AbortController | undefined;

function ensureMounted() {
  if (app) return;
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 1500 } } });
  app = createApp(
    defineComponent({
      setup: () => () => {
        const api = apiClient.value;
        if (authPhase.value === 'authenticated' && api) {
          return selected.value
            ? h(Session, { key: selected.value, api, id: selected.value })
            : h('main', { class: 'vue-preview' }, [
                header('会话详情'),
                notice('在工作区选择一段会话，查看历史和最新进展。'),
              ]);
        }
        if (authPhase.value === 'restoring') {
          return h('main', { class: 'vue-preview' }, [header('会话详情'), notice('正在读取会话…')]);
        }
        if (authPhase.value === 'error') {
          return h('main', { class: 'vue-preview' }, [
            header('会话详情'),
            notice(authError.value || '服务暂时不可用，请稍后重试。', 'alert'),
          ]);
        }
        return h('main', { class: 'vue-preview' }, [
          header('会话详情'),
          notice('请通过服务提供的访问链接打开完整工作区。'),
        ]);
      },
    }),
  );
  app.use(VueQueryPlugin, { queryClient: cache }).mount('#root');
}

function transitionUnauthenticated() {
  refreshController?.abort();
  refreshController = undefined;
  token = undefined;
  apiClient.value = undefined;
  authError.value = '';
  authPhase.value = 'unauthenticated';
  cache?.clear();
}

function activateAuthenticatedToken(nextToken: string) {
  refreshController?.abort();
  refreshController = undefined;
  storeToken(nextToken);
  if (apiClient.value && authPhase.value === 'authenticated') {
    token = nextToken;
    apiClient.value.setToken(nextToken);
    return;
  }
  token = nextToken;
  authError.value = '';
  cache?.clear();
  const onTokenExpired = createTokenRefreshHandler(() => {
    clearAccessToken();
    transitionUnauthenticated();
  });
  apiClient.value = new PierClient({
    baseUrl: authApiBaseUrl(),
    token: nextToken,
    onTokenExpired,
  });
  authPhase.value = 'authenticated';
}

function restoreSessionFromCookie() {
  refreshController?.abort();
  const controller = new AbortController();
  refreshController = controller;
  authPhase.value = 'restoring';
  authError.value = '';
  void refreshWebSession({ allowLegacyMigration: true, signal: controller.signal })
    .then((result) => {
      if (controller.signal.aborted) return;
      refreshController = undefined;
      if (result.status === 'ok') {
        activateAuthenticatedToken(result.token);
        return;
      }
      if (result.status === 'unauthorized') {
        transitionUnauthenticated();
        return;
      }
      token = undefined;
      apiClient.value = undefined;
      authError.value = result.message;
      authPhase.value = 'error';
    })
    .catch((error: unknown) => {
      if (controller.signal.aborted) return;
      refreshController = undefined;
      token = undefined;
      apiClient.value = undefined;
      authError.value = problem(error);
      authPhase.value = 'error';
    });
}

function openLocation() {
  ensureMounted();
  const credential = readToken();
  selected.value = sessionInUrl();
  if (credential) {
    if (credential !== token || authPhase.value !== 'authenticated') {
      activateAuthenticatedToken(credential);
    }
    return;
  }
  if (authPhase.value !== 'authenticated' && !refreshController) {
    restoreSessionFromCookie();
  }
}

subscribeAuthChannel({
  onToken(nextToken) {
    activateAuthenticatedToken(nextToken);
  },
  onLogout() {
    clearAccessToken();
    transitionUnauthenticated();
  },
});
openLocation();
onNavigate(openLocation);

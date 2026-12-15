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
import { MessageFlow, RunningBar } from '@ai-pier/vue';
import { historyLimits, type ToolBodyRef } from '@ai-pier/core';
import { applyLiveConversation } from '@ai-pier/core/live';
import { pierCacheScope } from './pier-cache.ts';
import {
  agentName,
  isDeviceOffline,
  onNavigate,
  problem,
  readToken,
  sessionInUrl,
} from './environment.ts';
import {
  nearTranscriptEnd,
  restoreTranscriptPosition,
  visibleAnchor,
} from './transcript-viewport.ts';

function header(title: string, sessionId?: string, source?: string) {
  const href = sessionId ? '/#' + new URLSearchParams({ session: sessionId }) : '/';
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
    let anchor: ReturnType<typeof visibleAnchor>;
    function maintainPosition() {
      if (viewport.value) restoreTranscriptPosition(viewport.value, following.value, anchor);
    }
    watch(transcript, maintainPosition, { flush: 'post' });
    watch(
      [viewport, reading],
      ([element, content], _, onCleanup) => {
        if (!element || !content) return;
        const observer = new ResizeObserver(maintainPosition);
        observer.observe(element);
        observer.observe(content);
        onCleanup(() => observer.disconnect());
        maintainPosition();
      },
      { flush: 'post' },
    );
    function scrolled() {
      if (!viewport.value) return;
      following.value = nearTranscriptEnd(viewport.value);
      anchor = following.value ? undefined : visibleAnchor(viewport.value);
    }
    function loadEarlier() {
      if (viewport.value) anchor = visibleAnchor(viewport.value);
      following.value = false;
      void history.loadEarlier();
    }

    return () => {
      const err = detail.error.value ?? live.error.value;
      const data = transcript.value;
      const session = data?.session;
      const deviceOffline =
        isDeviceOffline(detail.error.value) || isDeviceOffline(live.error.value);
      const { page, loadingEarlier, error: historyError } = historySnapshot.value;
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
                  ref: viewport,
                  onScroll: scrolled,
                },
                [
                  h('div', { class: 'vue-preview-reading', ref: reading }, [
                    !deviceOffline &&
                      page?.history?.before &&
                      h(
                        'button',
                        {
                          type: 'button',
                          class: 'vue-preview-history',
                          disabled: loadingEarlier,
                          onClick: loadEarlier,
                        },
                        loadingEarlier ? '正在读取更早的消息…' : '查看更早的消息',
                      ),
                    historyError ? notice(problem(historyError), 'alert') : null,
                    data.messages.length
                      ? h(MessageFlow, {
                          sessionId: session.id,
                          agent: session.agent,
                          messages: data.messages,
                          turns: data.turns,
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
                        following.value = true;
                        anchor = undefined;
                        maintainPosition();
                      },
                    },
                    '回到最新消息',
                  ),
                !deviceOffline && h(RunningBar, { activity: session.activity, turns: data.turns }),
              ]),
            ]
          : !err && notice('正在读取会话…'),
      ]);
    };
  },
});

const selected = shallowRef('');
let token: string | undefined;
let app: ReturnType<typeof createApp> | undefined;
let cache: QueryClient | undefined;
function openLocation() {
  const credential = readToken();
  selected.value = sessionInUrl();
  if (app && credential === token) return;
  app?.unmount();
  cache?.clear();
  token = credential;
  const api = credential ? new PierClient({ token: credential }) : undefined;
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 1500 } } });
  app = createApp(
    defineComponent({
      setup: () => () =>
        api && selected.value
          ? h(Session, { key: selected.value, api, id: selected.value })
          : h('main', { class: 'vue-preview' }, [
              header('会话详情'),
              notice(
                api
                  ? '在工作区选择一段会话，查看历史和最新进展。'
                  : '请通过服务提供的访问链接打开完整工作区。',
              ),
            ]),
    }),
  );
  app.use(VueQueryPlugin, { queryClient: cache }).mount('#root');
}
openLocation();
onNavigate(openLocation);

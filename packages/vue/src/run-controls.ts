import {
  formatWorkDuration,
  runningBarPresentation,
  runningSparklePaths,
  transientNoticePresentation,
  waitingPresentation,
  waitKindLabel,
  resolveWaitLocale,
  workDisclosureLabel,
  type RunningBarProps as ReactRunningBarProps,
  type TransientNoticeLineProps as ReactTransientNoticeLineProps,
  type WaitLocale,
  type WorkDisclosureProps as ReactWorkDisclosureProps,
} from '@ai-pier/react';
import type { ActivityWaitItem } from '@ai-pier/core';
import {
  defineComponent,
  getCurrentInstance,
  h,
  ref,
  watch,
  type PropType,
  type SlotsType,
  type VNodeChild,
} from 'vue';

export type RunningBarProps = Omit<ReactRunningBarProps, 'leading' | 'trailing'>;
export type TransientNoticeLineProps = ReactTransientNoticeLineProps;
export type WaitingLineProps = {
  waiting: readonly ActivityWaitItem[];
  locale?: WaitLocale;
  className?: string;
};
export type WorkDisclosureProps = Omit<ReactWorkDisclosureProps, 'children' | 'onExpandedChange'>;

const LiveClock = defineComponent({
  props: { start: { type: Number, required: true }, locale: String as PropType<WaitLocale> },
  setup(props) {
    const now = ref(Date.now());
    watch(
      () => props.start,
      (_, __, cleanup) => {
        now.value = Date.now();
        const timer = setInterval(() => {
          now.value = Date.now();
        }, 1000);
        cleanup(() => clearInterval(timer));
      },
      { immediate: true },
    );
    return () =>
      h('span', formatWorkDuration(Math.max(0, now.value - props.start), true, props.locale));
  },
});

export const WaitingLine = defineComponent({
  name: 'PierWaitingLine',
  props: {
    waiting: { type: Array as PropType<readonly ActivityWaitItem[]>, required: true },
    locale: { type: String as PropType<WaitLocale>, default: undefined },
    className: String,
  },
  setup(props) {
    const expanded = ref(false);
    const region = 'pier-waiting-detail-' + getCurrentInstance()!.uid;
    return () => {
      const locale = resolveWaitLocale(props.locale);
      const presentation = waitingPresentation(props.waiting, locale);
      if (!presentation) return null;
      const expandable =
        props.waiting.length > 1 || props.waiting.some((item) => item.label || item.id);
      const children: VNodeChild[] = [
        h('span', { class: 'flow-waiting-glyph', 'aria-hidden': 'true' }, [
          h('span', { class: 'flow-waiting-dot' }),
        ]),
        h('span', { class: 'flow-waiting-label' }, presentation.headline),
      ];
      if (presentation.start !== undefined)
        children.push(
          h(LiveClock, { start: presentation.start, locale, class: 'flow-waiting-clock' }),
        );
      if (expandable)
        children.push(
          h(
            'span',
            {
              class: 'flow-waiting-chevron' + (expanded.value ? ' is-open' : ''),
              'aria-hidden': 'true',
            },
            '▾',
          ),
        );
      const detail =
        expandable && expanded.value
          ? h(
              'ul',
              { id: region, class: 'flow-waiting-detail' },
              props.waiting.map((item, index) => {
                const start = item.since ? Date.parse(item.since) : NaN;
                const name = waitKindLabel(item.kind, locale, item.count ?? 1);
                return h(
                  'li',
                  { key: item.id ?? item.label ?? index, 'data-waiting-kind': item.kind },
                  [
                    h('span', { class: 'flow-waiting-detail-name' }, item.label || item.id || name),
                    h('span', { class: 'flow-waiting-detail-kind' }, name),
                    Number.isFinite(start)
                      ? h(LiveClock, { start, locale, class: 'flow-waiting-clock' })
                      : null,
                  ],
                );
              }),
            )
          : null;
      return h(
        'div',
        {
          'data-pier-ui': '',
          'data-waiting-line': '',
          'data-waiting-kinds': presentation.groups.map((group) => group.kind).join(' '),
          'data-waiting-count': presentation.total,
          class: props.className ? 'flow-waiting ' + props.className : 'flow-waiting',
        },
        [
          h('span', { class: 'flow-waiting-sr-only', role: 'status' }, presentation.headline),
          h(
            'button',
            {
              type: 'button',
              class: 'flow-waiting-toggle',
              'aria-expanded': expandable ? expanded.value : undefined,
              'aria-controls': expandable ? region : undefined,
              title: presentation.description,
              onClick: expandable ? () => (expanded.value = !expanded.value) : undefined,
            },
            children,
          ),
          detail,
        ],
      );
    };
  },
});

export const TransientNoticeLine = defineComponent({
  name: 'PierTransientNoticeLine',
  props: {
    activity: { type: Object as PropType<TransientNoticeLineProps['activity']>, required: true },
    locale: { type: String as PropType<WaitLocale>, default: undefined },
    className: String,
  },
  setup(props) {
    return () => {
      const locale = resolveWaitLocale(props.locale);
      const presentation = transientNoticePresentation(props.activity, locale);
      if (!presentation) return null;
      return h(
        'div',
        {
          'data-pier-ui': '',
          'data-transient-notice': '',
          'data-notice-kind': presentation.kind,
          'data-notice-tone': presentation.tone,
          'data-notice-attempt': presentation.attempt,
          role: 'status',
          'aria-live': 'polite',
          title: presentation.tooltip,
          class: props.className
            ? `flow-transient-notice is-${presentation.tone} ${props.className}`
            : `flow-transient-notice is-${presentation.tone}`,
        },
        [
          h('span', { class: 'flow-transient-notice-glyph', 'aria-hidden': 'true' }, [
            h('span', { class: 'flow-transient-notice-dot' }),
          ]),
          h('div', { class: 'flow-transient-notice-body' }, [
            h('span', { class: 'flow-transient-notice-headline' }, presentation.headline),
            presentation.detail
              ? h('span', { class: 'flow-transient-notice-detail' }, presentation.detail)
              : null,
          ]),
        ],
      );
    };
  },
});

export const RunningBar = defineComponent({
  name: 'PierRunningBar',
  props: {
    activity: { type: Object as PropType<RunningBarProps['activity']>, required: true },
    turns: Array as PropType<NonNullable<RunningBarProps['turns']>>,
    pendingSince: Number,
    awaitingReply: Object as PropType<NonNullable<RunningBarProps['awaitingReply']>>,
    className: String,
    locale: String as PropType<WaitLocale>,
  },
  slots: Object as SlotsType<{ leading?: () => VNodeChild; trailing?: () => VNodeChild }>,
  setup(props, { slots }) {
    return () => {
      const locale = resolveWaitLocale(props.locale);
      const presentation = runningBarPresentation(
        props.activity,
        props.turns,
        props.pendingSince,
        props.awaitingReply,
        locale,
      );
      const transientNotice = transientNoticePresentation(props.activity, locale);
      const waiting =
        props.activity.waiting && props.activity.waiting.length > 0
          ? props.activity.waiting
          : undefined;
      if (!presentation && !waiting && !transientNotice) return null;
      const nodes: VNodeChild[] = [];
      if (presentation) {
        nodes.push(
          h(
            'div',
            {
              key: 'bar',
              'data-pier-ui': '',
              'data-running-bar': '',
              'data-activity': presentation.state,
              class: props.className,
            },
            [
              slots.leading
                ? slots.leading()
                : h(
                    'svg',
                    {
                      'aria-hidden': 'true',
                      width: 16,
                      height: 16,
                      viewBox: '0 0 24 24',
                      fill: 'none',
                      stroke: 'currentColor',
                      'stroke-width': 1.65,
                      'stroke-linecap': 'round',
                      'stroke-linejoin': 'round',
                    },
                    runningSparklePaths.map((d) => h('path', { d })),
                  ),
              h('span', { role: 'status', title: presentation.label }, presentation.label),
              h('div', { class: 'flow-running-controls' }, [
                presentation.start !== undefined
                  ? h(LiveClock, { start: presentation.start, locale, class: 'flow-running-clock' })
                  : null,
                slots.trailing?.(),
              ]),
            ],
          ),
        );
      }
      if (transientNotice) {
        nodes.push(h(TransientNoticeLine, { key: 'notice', activity: props.activity, locale }));
      }
      if (waiting) nodes.push(h(WaitingLine, { key: 'waiting', waiting, locale }));
      return nodes;
    };
  },
});

export const WorkDisclosure = defineComponent({
  name: 'PierWorkDisclosure',
  inheritAttrs: false,
  props: {
    id: { type: String, required: true },
    live: Boolean,
    start: Number,
    duration: Number,
    status: String as PropType<WorkDisclosureProps['status']>,
    toolCount: Number,
    heading: String,
    expanded: { type: Boolean, default: undefined },
  },
  emits: { 'update:expanded': (_value: boolean) => true },
  slots: Object as SlotsType<{ default?: () => VNodeChild }>,
  setup(props, { slots, emit }) {
    // Vue 3.3 predates useId. The component instance owns this region's ID.
    const region = 'pier-work-history-' + getCurrentInstance()!.uid;
    const localExpanded = ref(false);
    return () => {
      const expanded = props.expanded ?? localExpanded.value;
      const canExpand = !!slots.default;
      const locale = resolveWaitLocale();
      return h(
        'div',
        {
          'data-pier-ui': '',
          'data-testid': 'work-group',
          'data-message-id': 'work:' + props.id,
          class: 'flow-work',
        },
        [
          h(
            'button',
            {
              type: 'button',
              disabled: !canExpand,
              class: 'flow-work-toggle',
              'aria-expanded': canExpand ? expanded : undefined,
              'aria-controls': canExpand ? region : undefined,
              onClick: () => {
                if (props.expanded === undefined) localExpanded.value = !expanded;
                emit('update:expanded', !expanded);
              },
            },
            [
              props.live ? h('span', { 'aria-hidden': 'true', class: 'flow-work-spinner' }) : null,
              h('span', workDisclosureLabel(props.live, props.duration, props.heading, locale)),
              props.status === 'failed'
                ? h('span', { class: 'flow-work-error' }, '执行失败')
                : null,
              props.status === 'interrupted' ? h('span', '已中断') : null,
              props.live && props.toolCount
                ? h('span', { class: 'flow-work-count' }, '· 已执行 ' + props.toolCount + ' 步')
                : null,
              props.live && props.start !== undefined
                ? h(LiveClock, { start: props.start, locale, class: 'flow-work-clock' })
                : null,
              canExpand ? h('span', { 'aria-hidden': 'true', class: 'flow-work-chevron' }) : null,
            ],
          ),
          expanded && canExpand
            ? h('div', { id: region, class: 'flow-work-history' }, [slots.default?.()])
            : null,
        ],
      );
    };
  },
});

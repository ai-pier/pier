import {
  formatWorkDuration,
  runningBarPresentation,
  runningSparklePaths,
  workDisclosureLabel,
  type RunningBarProps as ReactRunningBarProps,
  type WorkDisclosureProps as ReactWorkDisclosureProps,
} from '@ai-pier/react';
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
export type WorkDisclosureProps = Omit<ReactWorkDisclosureProps, 'children' | 'onExpandedChange'>;

const LiveClock = defineComponent({
  props: { start: { type: Number, required: true } },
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
    return () => h('span', formatWorkDuration(Math.max(0, now.value - props.start), true));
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
  },
  slots: Object as SlotsType<{ leading?: () => VNodeChild; trailing?: () => VNodeChild }>,
  setup(props, { slots }) {
    return () => {
      const presentation = runningBarPresentation(
        props.activity,
        props.turns,
        props.pendingSince,
        props.awaitingReply,
      );
      if (!presentation) return null;
      return h(
        'div',
        {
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
              ? h(LiveClock, { start: presentation.start, class: 'flow-running-clock' })
              : null,
            slots.trailing?.(),
          ]),
        ],
      );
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
              h('span', workDisclosureLabel(props.live, props.duration, props.heading)),
              props.status === 'failed'
                ? h('span', { class: 'flow-work-error' }, '执行失败')
                : null,
              props.status === 'interrupted' ? h('span', '已中断') : null,
              props.live && props.toolCount
                ? h('span', { class: 'flow-work-count' }, '· 已执行 ' + props.toolCount + ' 步')
                : null,
              props.live && props.start !== undefined
                ? h(LiveClock, { start: props.start, class: 'flow-work-clock' })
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

import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  defineComponent,
  h,
  onBeforeUnmount,
  onMounted,
  ref,
  toRaw,
  watchEffect,
  type PropType,
} from 'vue';
import {
  PierSessionQuotaBadge as ReactBadge,
  type PierSessionQuotaBadgeProps,
} from '../ui/PierSessionQuotaBadge.tsx';
import type { UsageClientLike, UsageLocale, UsageTheme } from '../ui/format.ts';

/** Vue owns lifecycle only; quota facts and presentation are shared with the React/Web slot. */
export const PierSessionQuotaBadge = defineComponent({
  name: 'PierSessionQuotaBadge',
  props: {
    client: Object as PropType<UsageClientLike>,
    hubOrigin: String,
    token: String,
    fetch: Function as PropType<typeof fetch>,
    sessionId: { type: String, required: true },
    locale: { type: String as PropType<UsageLocale>, default: 'zh' },
    theme: String as PropType<UsageTheme>,
    refreshKey: [Number, String] as PropType<number | string>,
    className: String,
  },
  setup(props) {
    const container = ref<HTMLDivElement | null>(null);
    let root: Root | undefined;
    onMounted(() => {
      if (!container.value) return;
      root = createRoot(container.value);
      watchEffect(() =>
        root?.render(
          createElement(ReactBadge, {
            client: props.client ? toRaw(props.client) : undefined,
            hubOrigin: props.hubOrigin,
            token: props.token,
            fetch: props.fetch,
            sessionId: props.sessionId,
            locale: props.locale,
            theme: props.theme,
            refreshKey: props.refreshKey,
            className: props.className,
          } satisfies PierSessionQuotaBadgeProps),
        ),
      );
    });
    onBeforeUnmount(() => {
      const current = root;
      root = undefined;
      if (current) queueMicrotask(() => current.unmount());
    });
    return () => h('div', { ref: container, style: { display: 'contents' } });
  },
});

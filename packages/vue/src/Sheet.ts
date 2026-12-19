import { defineComponent, h, type PropType, type SlotsType, type VNodeChild } from 'vue';
import {
  PierSheet as ReactPierSheet,
  type PierSheetProps as ReactPierSheetProps,
  type PierSheetSnap,
} from '@ai-pier/react';
import { wrapReactComponent } from './bridge.ts';

export type { PierSheetSnap };
export type PierSheetProps = Omit<ReactPierSheetProps, 'children' | 'onOpenChange'> & {
  onOpenChange?: ReactPierSheetProps['onOpenChange'];
};
export type PierSheetSlots = { default?: () => VNodeChild };

const SheetView = wrapReactComponent(ReactPierSheet);

/**
 * Vue bridge for the native `<dialog>` bottom sheet. Supports `v-model:open`
 * (emits `update:open`) as well as an explicit `onOpenChange` callback; like
 * the React component it never touches `window.history`.
 */
export const PierSheet = defineComponent({
  name: 'PierSheet',
  props: {
    open: { type: Boolean, required: true },
    onOpenChange: Function as PropType<ReactPierSheetProps['onOpenChange']>,
    title: String,
    snap: String as PropType<PierSheetSnap>,
    className: String,
    testId: String,
    theme: String as PropType<ReactPierSheetProps['theme']>,
    locale: String as PropType<ReactPierSheetProps['locale']>,
    ariaLabel: String,
  },
  emits: { 'update:open': (open: boolean) => typeof open === 'boolean' },
  slots: Object as SlotsType<PierSheetSlots>,
  setup(props, { emit, slots }) {
    // Stable identity across renders so the React sheet does not re-bind.
    const onOpenChange = (open: boolean) => {
      props.onOpenChange?.(open);
      emit('update:open', open);
    };
    // Veaury maps the Vue default slot onto React `children`.
    return () =>
      h(
        SheetView,
        {
          open: props.open,
          onOpenChange,
          title: props.title,
          snap: props.snap,
          className: props.className,
          testId: props.testId,
          theme: props.theme,
          locale: props.locale,
          ariaLabel: props.ariaLabel,
        } satisfies Omit<ReactPierSheetProps, 'children'>,
        { default: () => slots.default?.() },
      );
  },
});

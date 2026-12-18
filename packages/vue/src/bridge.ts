import { createElement, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyReactInVue, VueContainer } from 'veaury';
import { h, type Component, type VNode, type VNodeChild } from 'vue';

// Register React 19 on this adapter only. Host applications keep their own Veaury options.
const host = { style: { display: 'contents' } };
const options = {
  react: { createRoot, componentWrap: 'div', componentWrapAttrs: host, slotWrapAttrs: host },
  vue: { componentWrapAttrs: host, slotWrapAttrs: host },
};

// Session embeds need a real flex box (not display:contents) so a finite-height
// host column can constrain the bridge and let the transcript scroll internally.
// Veaury's default `componentWrapAttrs` sets inline `style: { all: 'unset' }`
// and shallow-merges keys via `{ ...origin, ...override }`; passing an explicit
// empty `style` object clears Veaury's inline `all: unset` so `.pier-vue-embed-bridge`
// rules in `@ai-pier/vue/styles.css` take effect without blocking host overrides.
const embedBridgeAttrs = { class: 'pier-vue-embed-bridge', style: {} };
const embedOptions = {
  react: {
    createRoot,
    componentWrap: 'div',
    componentWrapAttrs: embedBridgeAttrs,
    slotWrapAttrs: host,
  },
  vue: { componentWrapAttrs: host, slotWrapAttrs: host },
};

export function wrapReactComponent<P extends object>(component: ComponentType<P>): Component {
  return applyReactInVue(component, options);
}

export function wrapReactEmbedComponent<P extends object>(component: ComponentType<P>): Component {
  return applyReactInVue(component, embedOptions);
}

const Slot = VueContainer as ComponentType<{
  node: () => VNodeChild;
  'veaury-options': typeof options;
}>;

export function slotNode(render: () => VNodeChild): ReactNode {
  // Evaluate in Vue's render effect so injection, directives and reactive slot content work.
  return createElement(Slot, { node: render, 'veaury-options': options });
}

const Preset = wrapReactComponent(({ render }: { render: () => ReactNode }) => render());

export function vuePreset(node: ReactNode): VNode {
  // A stable VNode type lets Vue patch :is="preset" as streaming props change.
  return h(Preset, { render: () => node });
}

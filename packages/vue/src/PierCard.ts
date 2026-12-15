import {
  defineComponent,
  h,
  inject,
  type App,
  type InjectionKey,
  type PropType,
  type VNodeChild,
} from 'vue';
import type { PierCardData } from '@ai-pier/core';

export interface PierCardContext {
  card: PierCardData;
  sessionId?: string;
  messageId?: string;
}
export interface PierCardExtension {
  type: string;
  version: number;
  render(context: PierCardContext): VNodeChild;
}
export interface PierCards {
  install(app: App): void;
  resolve(card: PierCardData): PierCardExtension['render'] | undefined;
}
const defaultCards: InjectionKey<PierCards> = Symbol('pier-card-extensions');

export function createPierCards(extensions: readonly PierCardExtension[]): PierCards {
  const renderers = new Map<string, PierCardExtension['render']>();
  for (const { type, version, render } of extensions) {
    const key = type + '@' + version;
    if (
      !type.trim() ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      typeof render !== 'function'
    )
      throw new Error('Invalid card renderer: ' + key);
    if (renderers.has(key)) throw new Error('Duplicate card renderer: ' + key);
    renderers.set(key, render);
  }
  const cards: PierCards = {
    install(app) {
      app.provide(defaultCards, cards);
    },
    resolve(card) {
      return renderers.get(card.type + '@' + card.version);
    },
  };
  return cards;
}

export function usePierCards() {
  return inject(defaultCards, undefined);
}

export const PierCard = defineComponent({
  name: 'PierCard',
  props: {
    card: { type: Object as PropType<PierCardData>, required: true },
    extensions: Object as PropType<PierCards>,
    sessionId: String,
    messageId: String,
  },
  setup(props) {
    const defaults = usePierCards();
    return () => {
      const render = (props.extensions ?? defaults)?.resolve(props.card);
      return render
        ? render({ card: props.card, sessionId: props.sessionId, messageId: props.messageId })
        : h('span', props.card.summary);
    };
  },
});

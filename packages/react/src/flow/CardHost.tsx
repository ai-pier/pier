import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { Message } from '@ai-pier/core';
import {
  cardReply,
  type CardReply as NativeReply,
  type OpenTarget,
} from './rich-content/action.ts';

import type { CardReply } from './card-reply.ts';
export { composeCardReply, type CardReply } from './card-reply.ts';
export type { OpenTarget } from './rich-content/action.ts';

export interface CardHostProps {
  children: ReactNode;
  onReply?: (request: CardReply) => void | Promise<void>;
  canOpen?: (target: OpenTarget) => boolean;
  onOpen?: (target: OpenTarget) => void | Promise<void>;
}
const Actions = createContext<Omit<CardHostProps, 'children'>>({});
/** Bind actions to the owning conversation. Without a handler the corresponding action stays read-only. */
export function CardHost({ children, onReply, onOpen, canOpen }: CardHostProps) {
  return <Actions.Provider value={{ onReply, onOpen, canOpen }}>{children}</Actions.Provider>;
}
export const useCardHost = () => useContext(Actions);

const Receipts = createContext<ReadonlyMap<string, NativeReply>>(new Map());
/** A view's reply is a user message in its original transcript; reconstruct it on every fresh mount. */
export function CardHistory({
  messages,
  children,
}: {
  messages: readonly Message[];
  children: ReactNode;
}) {
  const receipts = useMemo(() => {
    const found = new Map<string, NativeReply>();
    for (const item of messages) {
      if (item.role !== 'user' || item.presentation || !item.text.includes('<persona-action '))
        continue;
      const receipt = cardReply(item.text);
      if (receipt && !found.has(receipt.view)) found.set(receipt.view, receipt);
    }
    return found;
  }, [messages]);
  return <Receipts.Provider value={receipts}>{children}</Receipts.Provider>;
}
export const useCardReceipt = (viewId?: string) => useContext(Receipts).get(viewId ?? '');

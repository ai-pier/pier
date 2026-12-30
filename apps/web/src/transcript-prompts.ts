import { parsePromptEnvelopes, type Detail } from '@ai-pier/core';
import type { BubblePresentation } from '@ai-pier/core/plugin';
import { selectExchanges } from '@ai-pier/core/timeline';

export function userPrompts(
  messages: Detail['messages'],
  transform: (text: string) => BubblePresentation = (text) => ({
    text,
  }),
) {
  return selectExchanges(messages).flatMap(({ prompt }) => {
    if (!prompt.length) return [];
    const raw = prompt
      .filter((m) => !m.presentation)
      .map((m) => m.text)
      .join(' ');
    const outer = transform(raw);
    const mentions = parsePromptEnvelopes(outer.text);
    const text =
      (mentions.text === outer.text ? mentions.text : transform(mentions.text).text).trim() ||
      outer.pills?.[0]?.label ||
      '';
    return [{ id: prompt[0].id, text: text.slice(0, 120) || '附件' }];
  });
}

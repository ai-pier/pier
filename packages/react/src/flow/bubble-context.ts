import { createContext } from 'react';
import type { BubblePresentation } from '@ai-pier/core/plugin';

/**
 * Lightweight React contexts shared between `PierPluginHost`, `Workspace`, and
 * `UserBubble`. Kept in a dependency-free module so shell/sidebar bundles can
 * provide these contexts without pulling in `react-markdown` or `micromark`.
 */
export const BubbleTransformer = createContext<(text: string) => BubblePresentation>((text) => ({
  text,
}));

export const UserBubbleMarkdown = createContext(false);

import { saveDraft, type Draft } from './draft-persistence.ts';

export const draftEvent = 'pier-draft';
export const composerFocusEvent = 'pier-composer-focus';

export function writeComposerDraft(id: string, draft: Draft): void {
  saveDraft(id, draft);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(draftEvent));
  }
}

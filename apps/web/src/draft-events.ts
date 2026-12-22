import { saveDraft, type Draft } from './draft-persistence.ts';

export const draftEvent = 'pier-draft';
export const composerFocusEvent = 'pier-composer-focus';
export const MAX_CONTEXT_TEXT_LENGTH = 64_000;

export function combineDraftText(existing: string, addition: string): string {
  if (!addition) return existing;
  if (!existing) return addition;
  if (existing.endsWith('\n\n')) return existing + addition;
  if (existing.endsWith('\n')) return existing + '\n' + addition;
  return existing + '\n\n' + addition;
}

export function writeComposerDraft(id: string, draft: Draft): void {
  saveDraft(id, draft);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(draftEvent));
  }
}

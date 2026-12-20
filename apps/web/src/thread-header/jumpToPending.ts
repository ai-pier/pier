export function jumpToPending(root: HTMLElement | null) {
  if (!root) return;
  const card = root.querySelector<HTMLElement>('.approval-card, .question-card, .question-reopen');
  if (card?.matches('.question-reopen')) {
    card.click();
    return;
  }
  const target =
    card ??
    root.querySelector<HTMLElement>(
      '.review-trigger, .composer textarea, .composer [contenteditable=true]',
    );
  if (!target) return;
  target.scrollIntoView({ block: 'nearest' });
  (
    target.querySelector<HTMLElement>(
      '.question-option, .decision-actions button:enabled, input:enabled',
    ) ?? target
  ).focus({
    preventScroll: true,
  });
}

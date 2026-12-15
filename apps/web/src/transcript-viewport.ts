export function nearTranscriptEnd(viewport: HTMLElement) {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 32;
}

/** Keep the first visible message at the same offset when the transcript changes. */
export function visibleAnchor(viewport: HTMLElement) {
  const edge = viewport.getBoundingClientRect().top;
  let anchor;
  for (const element of viewport.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const rect = element.getBoundingClientRect();
    if (!rect.height || rect.bottom <= edge) continue;
    const current = { element, id: element.dataset.messageId!, offset: rect.top - edge };
    if (rect.top > edge) return anchor ?? current;
    // Open work contains nested steps. Keep the innermost visible entry in place.
    anchor = current;
  }
  return anchor;
}

export function restoreTranscriptPosition(
  viewport: HTMLElement,
  follow: boolean,
  anchor: ReturnType<typeof visibleAnchor>,
) {
  if (follow) {
    viewport.scrollTop = viewport.scrollHeight;
  } else if (anchor) {
    const { element, id, offset } = anchor;
    const current = viewport.contains(element)
      ? element
      : viewport.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
    if (current) {
      const top = current.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      viewport.scrollTop += top - offset;
    }
  }
}

export type GithubAlertType = 'note' | 'tip' | 'important' | 'warning' | 'caution';

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: {
    hProperties?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

const ALERT_MARKER_RE =
  /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*(?:\r?\n|$)|[ \t]+(?=\S))/i;

/**
 * Remark plugin that transforms GitHub Flavored Markdown Alerts
 * (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`)
 * into annotated `blockquote` elements (`data-alert-type`, `class="markdown-alert ..."`),
 * stripping the raw `[!TYPE]` marker cleanly from the rendered body.
 */
export function remarkGithubAlerts() {
  return (tree: MdastNode) => {
    const walk = (node: MdastNode) => {
      if (!Array.isArray(node.children)) return;
      for (const child of node.children) {
        if (child.type === 'blockquote' && Array.isArray(child.children) && child.children.length) {
          transformAlertBlockquote(child);
        }
        walk(child);
      }
    };
    walk(tree);
  };
}

function transformAlertBlockquote(blockquote: MdastNode): void {
  const firstChild = blockquote.children?.[0];
  if (!firstChild || firstChild.type !== 'paragraph' || !Array.isArray(firstChild.children)) return;
  const firstInline = firstChild.children[0];
  if (!firstInline || firstInline.type !== 'text' || typeof firstInline.value !== 'string') return;

  const match = ALERT_MARKER_RE.exec(firstInline.value);
  if (!match) return;

  const alertType = match[1].toLowerCase() as GithubAlertType;
  const remainder = firstInline.value.slice(match[0].length);

  if (remainder.length > 0) {
    firstInline.value = remainder;
  } else {
    firstChild.children.shift();
    if (firstChild.children[0]?.type === 'break') {
      firstChild.children.shift();
    }
    if (
      firstChild.children[0]?.type === 'text' &&
      typeof firstChild.children[0].value === 'string'
    ) {
      firstChild.children[0].value = firstChild.children[0].value.replace(/^[ \t]*\r?\n/, '');
    }
  }

  if (firstChild.children.length === 0) {
    blockquote.children!.shift();
  }

  blockquote.data ??= {};
  const existing = blockquote.data.hProperties ?? {};
  const prevClasses = Array.isArray(existing.className)
    ? existing.className.map(String)
    : typeof existing.className === 'string'
      ? [existing.className]
      : [];
  blockquote.data.hProperties = {
    ...existing,
    className: [...prevClasses, 'markdown-alert', `markdown-alert-${alertType}`],
    'data-alert-type': alertType,
  };
}

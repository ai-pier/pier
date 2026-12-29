import type {
  MessageSelectionKind,
  PierWebPluginHost,
  PluginMessageExcerpt,
} from '@ai-pier/core/plugin';
import { matterLimits, matterMemoryKeyPattern, type MatterWorkspaceSnapshot } from '../model.ts';

export interface SaveMemoryDraft {
  matterId: string;
  matterTitle: string;
  sessionId: string;
  sessionTitle: string;
  selectionKind: MessageSelectionKind;
  excerptCount: number;
  initialKey: string;
  initialTitle: string;
  initialContent: string;
  onSaved?: () => void;
}

export interface SavedMemoryToastState {
  id: number;
  matterId: string;
  matterTitle: string;
  memoryKey: string;
  memoryTitle: string;
}

const SAVED_TOAST_TTL_MS = 7_000;
const MAX_DERIVED_TITLE_CHARS = 80;

function firstMeaningfulLine(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  for (const raw of lines) {
    const cleaned = raw
      .replace(/^[\s>#*-]+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned) return cleaned;
  }
  return '';
}

export function deriveMemoryTitleFromExcerpts(
  excerpts: readonly PluginMessageExcerpt[],
  isEn: boolean,
): string {
  for (const excerpt of excerpts) {
    const line = firstMeaningfulLine(excerpt.text);
    if (!line) continue;
    if (line.length <= MAX_DERIVED_TITLE_CHARS) return line;
    return line.slice(0, MAX_DERIVED_TITLE_CHARS - 1).trimEnd() + '…';
  }
  return isEn ? 'Saved message note' : '沉淀消息记录';
}

export function deriveMemoryKeyFromExcerpts(
  excerpts: readonly PluginMessageExcerpt[],
  nowMs: number = Date.now(),
): string {
  const suffix = Math.max(0, Math.floor(nowMs)).toString(36).slice(-6);
  const firstLine = excerpts.map((item) => firstMeaningfulLine(item.text)).find(Boolean) ?? '';
  const asciiSlug = firstLine
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  const prefix = asciiSlug && /^[a-z0-9]/.test(asciiSlug) ? asciiSlug : 'note';
  const candidate = `${prefix}-${suffix}`.slice(0, 64).replace(/[^a-z0-9._-]/g, '');
  if (matterMemoryKeyPattern.test(candidate)) return candidate;
  return `note-${suffix || '1'}`;
}

export function deriveMemoryContentFromExcerpts(
  excerpts: readonly PluginMessageExcerpt[],
  isEn: boolean,
): string {
  const nonEmpty = excerpts
    .map((item) => ({ item, text: item.text.replace(/\r\n?/g, '\n').trim() }))
    .filter((entry) => entry.text.length > 0);
  if (!nonEmpty.length) return '';
  let body: string;
  if (nonEmpty.length === 1) {
    body = nonEmpty[0].text;
  } else {
    body = nonEmpty
      .map(({ item, text }) => {
        const label = item.role === 'user' ? (isEn ? 'User' : '用户') : isEn ? 'Assistant' : '助手';
        return `[${label}]\n${text}`;
      })
      .join('\n\n---\n\n');
  }
  if (body.length <= matterLimits.memoryContentChars) return body;
  const suffix = isEn ? '\n… (truncated)' : '\n…（已截断）';
  return body.slice(0, matterLimits.memoryContentChars - suffix.length).trimEnd() + suffix;
}

export function createSaveMemoryController({
  host,
  getWorkspace,
  onInvalidate,
}: {
  host: PierWebPluginHost;
  getWorkspace(): MatterWorkspaceSnapshot | undefined;
  onInvalidate(): void;
}) {
  let draft: SaveMemoryDraft | null = null;
  let toast: SavedMemoryToastState | null = null;
  let seq = 0;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  function clearToastTimer() {
    if (toastTimer !== undefined) {
      clearTimeout(toastTimer);
      toastTimer = undefined;
    }
  }

  function dismissToast() {
    clearToastTimer();
    if (!toast) return;
    toast = null;
    onInvalidate();
  }

  function closeModal() {
    if (!draft) return;
    draft = null;
    onInvalidate();
  }

  function notifySaved(entry: {
    matterId: string;
    matterTitle: string;
    key: string;
    title: string;
  }) {
    const onSaved = draft?.onSaved;
    draft = null;
    clearToastTimer();
    const id = ++seq;
    toast = {
      id,
      matterId: entry.matterId,
      matterTitle: entry.matterTitle,
      memoryKey: entry.key,
      memoryTitle: entry.title,
    };
    onInvalidate();
    onSaved?.();
    toastTimer = setTimeout(() => {
      toastTimer = undefined;
      if (toast?.id !== id) return;
      toast = null;
      onInvalidate();
    }, SAVED_TOAST_TTL_MS);
  }

  const unregister = host.registerMessageActionProvider((ctx) => {
    const workspace = getWorkspace();
    if (!workspace || !ctx.excerpts.length) return [];
    const binding = workspace.bindings.find(
      (item) => item.focused !== false && item.sessionId === ctx.session.id,
    );
    if (!binding) return [];
    const matter = workspace.matters.find((item) => item.id === binding.matterId);
    if (!matter || matter.status !== 'active') return [];
    const label = ctx.isEn ? 'Save to Memory' : '沉淀进记忆';
    const title = ctx.isEn
      ? `Save to "${matter.title}" shared memory`
      : `沉淀进「${matter.title}」共享记忆`;

    return [
      {
        id: 'matters-save-memory',
        label,
        title,
        icon: 'bookmark',
        tone: 'primary',
        onSelect: () => {
          draft = {
            matterId: matter.id,
            matterTitle: matter.title,
            sessionId: ctx.session.id,
            sessionTitle: ctx.session.title || ctx.session.id,
            selectionKind: ctx.selectionKind,
            excerptCount: ctx.excerpts.length,
            initialKey: deriveMemoryKeyFromExcerpts(ctx.excerpts),
            initialTitle: deriveMemoryTitleFromExcerpts(ctx.excerpts, ctx.isEn),
            initialContent: deriveMemoryContentFromExcerpts(ctx.excerpts, ctx.isEn),
            onSaved: ctx.close,
          };
          onInvalidate();
        },
      },
    ];
  });

  return {
    getDraft: () => draft,
    getToast: () => toast,
    closeModal,
    dismissToast,
    notifySaved,
    dispose() {
      clearToastTimer();
      unregister();
      draft = null;
      toast = null;
    },
  };
}

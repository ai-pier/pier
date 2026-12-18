import { Facet, Prec, type EditorState, type Extension } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  keymap,
  type DecorationSet,
  type KeyBinding,
  type ViewUpdate,
} from '@codemirror/view';
import { defaultKeymap, historyKeymap, insertNewlineAndIndent } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { commonmarkLanguage, markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';

export const mentionTitlesFacet = Facet.define<readonly string[], readonly string[]>({
  combine(values) {
    const out: string[] = [];
    for (const list of values) {
      for (const title of list) {
        if (title.trim()) out.push(title);
      }
    }
    return out;
  },
});

const TASK_LIST_RE = /^([ \t]*)([-*+]) \[([ xX])\] (.*)$/;
const UNORDERED_LIST_RE = /^([ \t]*)([-*+]) (.*)$/;
const ORDERED_LIST_RE = /^([ \t]*)(\d+)([.)]) (.*)$/;
const BLOCKQUOTE_RE = /^([ \t]*(?:> ?)+)(.*)$/;
const LIST_LINE_RE = /^[ \t]*(?:[-*+]|\d+[.)]) /;

/**
 * Determine whether the cursor at `pos` is currently inside a fenced code block
 * using the live Lezer Markdown syntax tree (covers top-level, blockquote-nested,
 * and list-indented fenced blocks, and returns false on/after a closing fence line).
 */
export function isInsideFencedCode(state: EditorState, pos: number): boolean {
  const doc = state.doc;
  const cursorLine = doc.lineAt(pos).number;
  const tree = syntaxTree(state);
  const probes = pos > 0 ? [pos, pos - 1] : [pos];

  for (const probe of probes) {
    let node = tree.resolveInner(probe, -1) as ReturnType<typeof tree.resolveInner> | null;
    while (node) {
      if (node.name === 'FencedCode') {
        const startLine = doc.lineAt(node.from).number;
        const endLine = doc.lineAt(node.to).number;
        let hasClosingFence = false;
        let markCount = 0;
        let child = node.firstChild;
        while (child) {
          if (child.name === 'CodeMark') {
            markCount++;
            if (markCount >= 2 && doc.lineAt(child.from).number === endLine) {
              hasClosingFence = true;
            }
          }
          child = child.nextSibling;
        }
        if (hasClosingFence && cursorLine >= endLine) return false;
        if (cursorLine >= startLine) return true;
      }
      node = node.parent;
    }
  }
  return false;
}

/**
 * Handle smart Enter inside fenced code blocks, lists, and blockquotes.
 * Returns true if the Enter keypress was consumed (newline, continuation, or empty-item exit).
 */
export function handleSmartMarkdownEnter(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.from);

  if (isInsideFencedCode(state, sel.from)) {
    const indent = /^[ \t]*/.exec(line.text)?.[0] ?? '';
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: '\n' + indent },
      selection: { anchor: sel.from + 1 + indent.length },
    });
    return true;
  }

  if (sel.empty || state.doc.lineAt(sel.to).number === line.number) {
    const offsetInLine = sel.from - line.from;
    const text = line.text;

    const taskMatch = TASK_LIST_RE.exec(text);
    if (taskMatch) {
      const prefixLen = taskMatch[1].length + taskMatch[2].length + 5;
      if (offsetInLine >= prefixLen) {
        if (!taskMatch[4].trim() && sel.empty && sel.from === line.to) {
          view.dispatch({
            changes: { from: line.from, to: line.to, insert: '' },
            selection: { anchor: line.from },
          });
          return true;
        }
        const nextPrefix = `\n${taskMatch[1]}${taskMatch[2]} [ ] `;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: nextPrefix },
          selection: { anchor: sel.from + nextPrefix.length },
        });
        return true;
      }
    }

    const ulMatch = UNORDERED_LIST_RE.exec(text);
    if (ulMatch) {
      const prefixLen = ulMatch[1].length + ulMatch[2].length + 1;
      if (offsetInLine >= prefixLen) {
        if (!ulMatch[3].trim() && sel.empty && sel.from === line.to) {
          view.dispatch({
            changes: { from: line.from, to: line.to, insert: '' },
            selection: { anchor: line.from },
          });
          return true;
        }
        const nextPrefix = `\n${ulMatch[1]}${ulMatch[2]} `;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: nextPrefix },
          selection: { anchor: sel.from + nextPrefix.length },
        });
        return true;
      }
    }

    const olMatch = ORDERED_LIST_RE.exec(text);
    if (olMatch) {
      const prefixLen = olMatch[1].length + olMatch[2].length + olMatch[3].length + 1;
      if (offsetInLine >= prefixLen) {
        if (!olMatch[4].trim() && sel.empty && sel.from === line.to) {
          view.dispatch({
            changes: { from: line.from, to: line.to, insert: '' },
            selection: { anchor: line.from },
          });
          return true;
        }
        const nextNum = Number(olMatch[2]) + 1;
        const nextPrefix = `\n${olMatch[1]}${nextNum}${olMatch[3]} `;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: nextPrefix },
          selection: { anchor: sel.from + nextPrefix.length },
        });
        return true;
      }
    }

    const quoteMatch = BLOCKQUOTE_RE.exec(text);
    if (quoteMatch) {
      const prefixLen = quoteMatch[1].length;
      if (offsetInLine >= prefixLen) {
        if (!quoteMatch[2].trim() && sel.empty && sel.from === line.to) {
          view.dispatch({
            changes: { from: line.from, to: line.to, insert: '' },
            selection: { anchor: line.from },
          });
          return true;
        }
        const normalized = quoteMatch[1].endsWith(' ') ? quoteMatch[1] : quoteMatch[1] + ' ';
        const nextPrefix = `\n${normalized}`;
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: nextPrefix },
          selection: { anchor: sel.from + nextPrefix.length },
        });
        return true;
      }
    }
  }

  return false;
}

export function toggleInlineWrap(view: EditorView, marker: string): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const sel = state.selection.main;
  const doc = state.doc;
  const m = marker.length;

  if (sel.empty) {
    const before = doc.sliceString(Math.max(0, sel.from - m), sel.from);
    const after = doc.sliceString(sel.from, Math.min(doc.length, sel.from + m));
    if (before === marker && after === marker) {
      view.dispatch({
        changes: { from: sel.from - m, to: sel.from + m, insert: '' },
        selection: { anchor: sel.from - m },
      });
      return true;
    }
    view.dispatch({
      changes: { from: sel.from, to: sel.from, insert: marker + marker },
      selection: { anchor: sel.from + m },
    });
    return true;
  }

  const selected = doc.sliceString(sel.from, sel.to);
  const canUnwrapInner =
    selected.length >= m * 2 &&
    selected.startsWith(marker) &&
    selected.endsWith(marker) &&
    (marker !== '*' || !selected.startsWith('**') || selected.startsWith('***'));

  if (canUnwrapInner) {
    const unwrapped = selected.slice(m, selected.length - m);
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: unwrapped },
      selection: { anchor: sel.from, head: sel.from + unwrapped.length },
    });
    return true;
  }

  const before = sel.from >= m ? doc.sliceString(sel.from - m, sel.from) : '';
  const after = sel.to + m <= doc.length ? doc.sliceString(sel.to, sel.to + m) : '';
  const prevChar = sel.from > m ? doc.sliceString(sel.from - m - 1, sel.from - m) : '';
  const nextChar = sel.to + m < doc.length ? doc.sliceString(sel.to + m, sel.to + m + 1) : '';
  const isExactSurrounding =
    before === marker &&
    after === marker &&
    (marker !== '*' ||
      (prevChar !== '*' && nextChar !== '*') ||
      (sel.from >= 3 &&
        doc.sliceString(sel.from - 3, sel.from) === '***' &&
        doc.sliceString(sel.to, sel.to + 3) === '***'));

  if (isExactSurrounding) {
    view.dispatch({
      changes: [
        { from: sel.from - m, to: sel.from, insert: '' },
        { from: sel.to, to: sel.to + m, insert: '' },
      ],
      selection: { anchor: sel.from - m, head: sel.to - m },
    });
    return true;
  }

  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: marker + selected + marker },
    selection: { anchor: sel.from + m, head: sel.to + m },
  });
  return true;
}

export function indentListLine(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.from);
  if (!LIST_LINE_RE.test(line.text)) return false;
  view.dispatch({
    changes: { from: line.from, to: line.from, insert: '  ' },
    selection: { anchor: sel.anchor + 2, head: sel.head + 2 },
  });
  return true;
}

export function outdentListLine(view: EditorView): boolean {
  const { state } = view;
  if (state.readOnly) return false;
  const sel = state.selection.main;
  const line = state.doc.lineAt(sel.from);
  if (!LIST_LINE_RE.test(line.text)) return false;
  let remove = 0;
  if (line.text.startsWith('  ')) remove = 2;
  else if (line.text.startsWith('\t') || line.text.startsWith(' ')) remove = 1;
  if (!remove) return false;
  view.dispatch({
    changes: { from: line.from, to: line.from + remove, insert: '' },
    selection: {
      anchor: Math.max(line.from, sel.anchor - remove),
      head: Math.max(line.from, sel.head - remove),
    },
  });
  return true;
}

class BulletWidget extends WidgetType {
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-md-bullet';
    span.setAttribute('aria-hidden', 'true');
    span.textContent = '•';
    return span;
  }
  ignoreEvent() {
    return false;
  }
}

class CodeFenceHeaderWidget extends WidgetType {
  readonly lang: string;
  constructor(lang: string) {
    super();
    this.lang = lang;
  }
  eq(other: CodeFenceHeaderWidget) {
    return other.lang === this.lang;
  }
  toDOM() {
    const span = document.createElement('span');
    span.className = this.lang ? 'cm-md-code-lang' : 'cm-md-code-cap';
    span.setAttribute('aria-hidden', 'true');
    if (this.lang) span.textContent = this.lang;
    return span;
  }
  ignoreEvent() {
    return false;
  }
}

class HrWidget extends WidgetType {
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-md-hr';
    span.setAttribute('aria-hidden', 'true');
    return span;
  }
  ignoreEvent() {
    return false;
  }
}

const bulletWidget = new BulletWidget();
const hrWidget = new HrWidget();

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function overlaps(ranges: readonly [number, number][], from: number, to: number): boolean {
  for (const [start, end] of ranges) {
    if (from < end && to > start) return true;
  }
  return false;
}

function buildLivePreviewDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const doc = state.doc;
  const focused = view.hasFocus;
  const selections = state.selection.ranges;

  const isRangeActive = (from: number, to: number) =>
    focused && selections.some((range) => range.from <= to && range.to >= from);

  const isLineActive = (lineFrom: number, lineTo: number) => isRangeActive(lineFrom, lineTo);

  const items: ReturnType<Decoration['range']>[] = [];
  const replaced: [number, number][] = [];
  const codeRegions: [number, number][] = [];
  const quoteLines = new Set<number>();

  const addReplace = (from: number, to: number, deco: Decoration) => {
    if (from >= to) return;
    if (doc.lineAt(from).number !== doc.lineAt(to).number) return;
    if (overlaps(replaced, from, to)) return;
    replaced.push([from, to]);
    items.push(deco.range(from, to));
  };

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        const name = node.name;

        if (name.startsWith('ATXHeading')) {
          const level = Number(name.slice('ATXHeading'.length));
          const line = doc.lineAt(node.from);
          items.push(
            Decoration.line({ attributes: { class: `cm-md-h cm-md-h${level}` } }).range(line.from),
          );
          const active = isLineActive(line.from, line.to);
          let cursor = node.node.firstChild;
          let seenOpening = false;
          while (cursor) {
            if (cursor.name === 'HeaderMark') {
              if (active) {
                items.push(
                  Decoration.mark({ class: 'cm-md-syntax' }).range(cursor.from, cursor.to),
                );
              } else if (!seenOpening) {
                const hasSpace = doc.sliceString(cursor.to, cursor.to + 1) === ' ';
                addReplace(
                  cursor.from,
                  hasSpace ? cursor.to + 1 : cursor.to,
                  Decoration.replace({}),
                );
              } else {
                const hasSpace =
                  cursor.from > line.from && doc.sliceString(cursor.from - 1, cursor.from) === ' ';
                addReplace(
                  hasSpace ? cursor.from - 1 : cursor.from,
                  cursor.to,
                  Decoration.replace({}),
                );
              }
              seenOpening = true;
            }
            cursor = cursor.nextSibling;
          }
          return;
        }

        if (name === 'StrongEmphasis') {
          items.push(Decoration.mark({ class: 'cm-md-strong' }).range(node.from, node.to));
          return;
        }

        if (name === 'Emphasis') {
          items.push(Decoration.mark({ class: 'cm-md-em' }).range(node.from, node.to));
          return;
        }

        if (name === 'Strikethrough') {
          items.push(Decoration.mark({ class: 'cm-md-strike' }).range(node.from, node.to));
          return;
        }

        if (name === 'EmphasisMark' || name === 'StrikethroughMark') {
          const parent = node.node.parent;
          if (parent && isRangeActive(parent.from, parent.to)) {
            items.push(Decoration.mark({ class: 'cm-md-syntax' }).range(node.from, node.to));
          } else {
            addReplace(node.from, node.to, Decoration.replace({}));
          }
          return;
        }

        if (name === 'InlineCode') {
          codeRegions.push([node.from, node.to]);
          const marks: Array<{ from: number; to: number }> = [];
          let child = node.node.firstChild;
          while (child) {
            if (child.name === 'CodeMark') marks.push({ from: child.from, to: child.to });
            child = child.nextSibling;
          }
          if (isRangeActive(node.from, node.to)) {
            items.push(
              Decoration.mark({ class: 'cm-md-inline-code is-editing' }).range(node.from, node.to),
            );
            for (const mark of marks) {
              items.push(Decoration.mark({ class: 'cm-md-syntax' }).range(mark.from, mark.to));
            }
          } else if (marks.length >= 2) {
            const open = marks[0];
            const close = marks[marks.length - 1];
            addReplace(open.from, open.to, Decoration.replace({}));
            if (close.from > open.to) {
              items.push(
                Decoration.mark({ class: 'cm-md-inline-code' }).range(open.to, close.from),
              );
            }
            addReplace(close.from, close.to, Decoration.replace({}));
          } else {
            items.push(Decoration.mark({ class: 'cm-md-inline-code' }).range(node.from, node.to));
          }
          return false;
        }

        if (name === 'Link') {
          let openBracket: { from: number; to: number } | undefined;
          let closeBracket: { from: number; to: number } | undefined;
          let child = node.node.firstChild;
          while (child) {
            if (child.name === 'LinkMark') {
              const markText = doc.sliceString(child.from, child.to);
              if (markText === '[' && !openBracket) {
                openBracket = { from: child.from, to: child.to };
              } else if (markText === ']' && !closeBracket) {
                closeBracket = { from: child.from, to: child.to };
              }
            }
            child = child.nextSibling;
          }
          if (
            openBracket &&
            closeBracket &&
            doc.sliceString(closeBracket.to, closeBracket.to + 1) === '('
          ) {
            const labelFrom = openBracket.to;
            const labelTo = closeBracket.from;
            const active = isRangeActive(node.from, node.to);
            if (labelTo > labelFrom) {
              items.push(Decoration.mark({ class: 'cm-md-link' }).range(labelFrom, labelTo));
            }
            if (active || labelTo <= labelFrom) {
              items.push(
                Decoration.mark({ class: 'cm-md-syntax' }).range(openBracket.from, openBracket.to),
              );
              if (node.to > closeBracket.from) {
                items.push(
                  Decoration.mark({ class: 'cm-md-syntax' }).range(closeBracket.from, node.to),
                );
              }
            } else {
              addReplace(openBracket.from, openBracket.to, Decoration.replace({}));
              if (doc.lineAt(closeBracket.from).number === doc.lineAt(node.to).number) {
                addReplace(closeBracket.from, node.to, Decoration.replace({}));
              } else if (node.to > closeBracket.from) {
                items.push(
                  Decoration.mark({ class: 'cm-md-syntax' }).range(closeBracket.from, node.to),
                );
              }
            }
          }
          return;
        }

        if (name === 'Blockquote') {
          const startLine = doc.lineAt(node.from).number;
          const endLine = doc.lineAt(node.to).number;
          for (let l = startLine; l <= endLine; l++) {
            if (quoteLines.has(l)) continue;
            quoteLines.add(l);
            items.push(
              Decoration.line({ attributes: { class: 'cm-md-quote' } }).range(doc.line(l).from),
            );
          }
          return;
        }

        if (name === 'QuoteMark') {
          const line = doc.lineAt(node.from);
          if (isLineActive(line.from, line.to)) {
            items.push(Decoration.mark({ class: 'cm-md-syntax' }).range(node.from, node.to));
          } else {
            const hasSpace = doc.sliceString(node.to, node.to + 1) === ' ';
            addReplace(node.from, hasSpace ? node.to + 1 : node.to, Decoration.replace({}));
          }
          return;
        }

        if (name === 'ListMark') {
          const line = doc.lineAt(node.from);
          const markText = doc.sliceString(node.from, node.to);
          items.push(
            Decoration.line({ attributes: { class: 'cm-md-list-line' } }).range(line.from),
          );
          if (isLineActive(line.from, line.to)) {
            items.push(
              Decoration.mark({ class: 'cm-md-syntax cm-md-list-mark' }).range(node.from, node.to),
            );
          } else if (/^[-*+]$/.test(markText)) {
            addReplace(node.from, node.to, Decoration.replace({ widget: bulletWidget }));
          } else {
            items.push(Decoration.mark({ class: 'cm-md-ol-mark' }).range(node.from, node.to));
          }
          return;
        }

        if (name === 'TaskMarker') {
          const line = doc.lineAt(node.from);
          items.push(
            Decoration.mark({
              class: isLineActive(line.from, line.to) ? 'cm-md-syntax' : 'cm-md-task-mark',
            }).range(node.from, node.to),
          );
          return;
        }

        if (name === 'FencedCode') {
          codeRegions.push([node.from, node.to]);
          const startLine = doc.lineAt(node.from);
          const endLine = doc.lineAt(node.to);
          let lang = '';
          let hasClosingFence = false;
          let child = node.node.firstChild;
          let markCount = 0;
          while (child) {
            if (child.name === 'CodeInfo') {
              lang = doc.sliceString(child.from, child.to).trim().split(/\s+/)[0] ?? '';
            } else if (child.name === 'CodeMark') {
              markCount++;
              if (markCount >= 2 && doc.lineAt(child.from).number === endLine.number) {
                hasClosingFence = true;
              }
            }
            child = child.nextSibling;
          }

          for (let l = startLine.number; l <= endLine.number; l++) {
            const line = doc.line(l);
            const classes = ['cm-md-codeblock'];
            if (l === startLine.number) classes.push('cm-md-codeblock-start');
            if (l === endLine.number) classes.push('cm-md-codeblock-end');

            if (l === startLine.number) {
              if (isLineActive(line.from, line.to)) {
                if (line.to > line.from) {
                  items.push(Decoration.mark({ class: 'cm-md-syntax' }).range(line.from, line.to));
                }
              } else {
                classes.push('cm-md-codeblock-header');
                addReplace(
                  line.from,
                  line.to,
                  Decoration.replace({ widget: new CodeFenceHeaderWidget(lang) }),
                );
              }
            } else if (l === endLine.number && hasClosingFence) {
              if (isLineActive(line.from, line.to)) {
                if (line.to > line.from) {
                  items.push(Decoration.mark({ class: 'cm-md-syntax' }).range(line.from, line.to));
                }
              } else {
                classes.push('cm-md-codeblock-fence-hidden');
                addReplace(line.from, line.to, Decoration.replace({}));
              }
            }

            items.push(
              Decoration.line({ attributes: { class: classes.join(' ') } }).range(line.from),
            );
          }
          return false;
        }

        if (name === 'HorizontalRule') {
          const line = doc.lineAt(node.from);
          if (isLineActive(line.from, line.to)) {
            items.push(Decoration.mark({ class: 'cm-md-syntax' }).range(node.from, node.to));
          } else {
            addReplace(node.from, node.to, Decoration.replace({ widget: hrWidget }));
          }
          return;
        }
      },
    });
  }

  const mentionTitles = state.facet(mentionTitlesFacet);
  if (mentionTitles.length > 0) {
    const ordered = [...new Set(mentionTitles)].sort((a, b) => b.length - a.length);
    const pattern = new RegExp(ordered.map((title) => escapeRegex('@' + title)).join('|'), 'g');
    for (const { from, to } of view.visibleRanges) {
      const slice = doc.sliceString(from, to);
      if (!slice.includes('@')) continue;
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(slice)) !== null) {
        const start = from + match.index;
        const end = start + match[0].length;
        if (overlaps(codeRegions, start, end)) continue;
        items.push(Decoration.mark({ class: 'cm-md-mention' }).range(start, end));
      }
    }
  }

  // Touch selection can still belong to the browser after a tap. Splitting
  // its text node to hide syntax then moves the next IME insertion to column 0.
  // EditContext has its own selection, independent of these DOM nodes.
  if (
    focused &&
    matchMedia('(pointer: coarse)').matches &&
    !('editContext' in view.contentDOM && view.contentDOM.editContext)
  ) {
    const line = doc.lineAt(state.selection.main.head);
    return Decoration.set(
      items.filter(({ from, to }) => from === to || to <= line.from || from >= line.to),
      true,
    );
  }
  return Decoration.set(items, true);
}

const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildLivePreviewDecorations(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        update.focusChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state) ||
        update.startState.facet(mentionTitlesFacet) !== update.state.facet(mentionTitlesFacet)
      ) {
        this.decorations = buildLivePreviewDecorations(update.view);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
  },
);

export const filteredDefaultKeymap: readonly KeyBinding[] = defaultKeymap.filter(
  (binding) =>
    binding.key !== 'Escape' &&
    binding.key !== 'Mod-Enter' &&
    binding.key !== 'Enter' &&
    binding.key !== 'Ctrl-k' &&
    binding.key !== 'Mod-k' &&
    binding.key !== 'Shift-Mod-k' &&
    binding.key !== 'Mod-Shift-k' &&
    binding.mac !== 'Ctrl-k',
);

export interface MarkdownEditorCallbacks {
  onSubmit(): void;
  shouldSubmitOnEnter(): boolean;
  isComposingKey(): boolean;
}

export function createMarkdownLiveExtensions(
  getCallbacks: () => MarkdownEditorCallbacks,
): Extension[] {
  const submit = () => {
    if (getCallbacks().isComposingKey()) return false;
    getCallbacks().onSubmit();
    return true;
  };

  const editorKeymap: KeyBinding[] = [
    { key: 'Mod-Enter', run: submit },
    { key: 'Ctrl-Enter', run: submit },
    { key: 'Meta-Enter', run: submit },
    {
      key: 'Shift-Enter',
      run: (view) =>
        getCallbacks().isComposingKey() || view.state.readOnly
          ? false
          : insertNewlineAndIndent(view),
    },
    {
      key: 'Enter',
      run(view) {
        if (getCallbacks().isComposingKey() || view.state.readOnly) return false;
        if (handleSmartMarkdownEnter(view)) return true;
        if (getCallbacks().shouldSubmitOnEnter()) {
          getCallbacks().onSubmit();
          return true;
        }
        return insertNewlineAndIndent(view);
      },
    },
    {
      key: 'Mod-b',
      run: (view) => (getCallbacks().isComposingKey() ? false : toggleInlineWrap(view, '**')),
    },
    {
      key: 'Mod-i',
      run: (view) => (getCallbacks().isComposingKey() ? false : toggleInlineWrap(view, '*')),
    },
    {
      key: 'Mod-e',
      run: (view) => (getCallbacks().isComposingKey() ? false : toggleInlineWrap(view, '`')),
    },
    {
      key: 'Tab',
      run: (view) => (getCallbacks().isComposingKey() ? false : indentListLine(view)),
    },
    {
      key: 'Shift-Tab',
      run: (view) => (getCallbacks().isComposingKey() ? false : outdentListLine(view)),
    },
  ];

  return [
    markdown({
      base: commonmarkLanguage,
      extensions: GFM,
      addKeymap: false,
      completeHTMLTags: false,
      pasteURLAsLink: false,
    }),
    EditorView.lineWrapping,
    livePreviewPlugin,
    Prec.highest(keymap.of(editorKeymap)),
    keymap.of([...filteredDefaultKeymap, ...historyKeymap]),
  ];
}

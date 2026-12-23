import { useMemo, useRef, useState } from 'react';
import { checkCard } from './rich-content/check-card.ts';
import { openTarget } from './rich-content/action.ts';
import { cardView, cardText } from './rich-content/card.ts';
import { CardHost, useCardHost, useCardReceipt, composeCardReply } from './CardHost.tsx';
import { HtmlPreview } from './HtmlPreview.tsx';
import { CardField, fieldValue } from './CardField.tsx';
import { CardChart } from './CardChart.tsx';
import { MarkdownTable, MarkdownTableCell, MarkdownTableHeader } from './MarkdownTable.tsx';
import { print, readView, record, rows, string, webLink, type CardItem } from './view-data.ts';

function itemText(item: CardItem, ...fields: string[]) {
  return fields
    .map((f) => string(item[f]))
    .filter(Boolean)
    .join(' · ');
}
function Item({ item }: { item: CardItem }) {
  switch (item.type) {
    case 'text':
      return item.style === 'code' ? (
        <pre>{string(item.text)}</pre>
      ) : (
        <p className="flow-lines">{string(item.text)}</p>
      );
    case 'metric':
      return (
        <div className="flow-metric" data-tone={string(item.tone)}>
          <small>{string(item.label)}</small>
          <strong>{string(item.value)}</strong>
          {string(item.detail) && <span>{string(item.detail)}</span>}
        </div>
      );
    case 'stat_grid':
      return (
        <div className="flow-stat-grid">
          {rows(item.stats).map((s, i) => (
            <Item key={i} item={{ ...s, type: 'metric' }} />
          ))}
        </div>
      );
    case 'progress':
      return (
        <div className="flow-stat" data-tone={string(item.tone)}>
          <span>{itemText(item, 'label', 'value', 'detail')}</span>
          {typeof item.ratio === 'number' && (
            <progress aria-label={string(item.label) || '进度'} max={1} value={item.ratio} />
          )}
        </div>
      );
    case 'table':
      return (
        <MarkdownTable>
          {string(item.caption) && <caption>{string(item.caption)}</caption>}
          <thead>
            <tr>
              {rows(item.columns).map((c, i) => (
                <MarkdownTableHeader key={i}>{string(c.title)}</MarkdownTableHeader>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.isArray(item.rows) &&
              item.rows.map(
                (row, i) =>
                  Array.isArray(row) && (
                    <tr key={i}>
                      {row.map((c, j) => (
                        <MarkdownTableCell key={j}>{string(c)}</MarkdownTableCell>
                      ))}
                    </tr>
                  ),
              )}
          </tbody>
        </MarkdownTable>
      );
    case 'chart':
      return <CardChart item={item} />;
    case 'divider':
      return <hr />;
    case 'header':
      return (
        <div>
          <strong>{string(item.title)}</strong>
          <p>{string(item.subtitle)}</p>
          {rows(item.facts).map((f, i) => (
            <div key={i}>{[string(f.label), string(f.value)].filter(Boolean).join(' · ')}</div>
          ))}
        </div>
      );
    case 'empty':
      return <p>{itemText(item, 'title', 'text', 'detail', 'subtitle')}</p>;
    case 'row':
      return (
        <div className="flow-card-row">
          <span>
            <strong>{string(item.title)}</strong>
            {record(item.badge) && (
              <small className="flow-tag" data-tone={string(item.badge.tone)}>
                {string(item.badge.text)}
              </small>
            )}
            {string(item.subtitle) && <span>{string(item.subtitle)}</span>}
          </span>
          <span>{string(item.value)}</span>
        </div>
      );
    case 'link': {
      const url = webLink(item.url);
      return url ? (
        <a href={url} target="_blank" rel="noopener noreferrer">
          {string(item.title) || url}
        </a>
      ) : (
        <span>{string(item.title) || string(item.url)}</span>
      );
    }
    case 'code':
      return (
        <div>
          <small>{itemText(item, 'path', 'language')}</small>
          <pre>{string(item.text)}</pre>
        </div>
      );
    case 'breadcrumb':
      return (
        <p>
          {rows(item.crumbs)
            .map((c) => string(c.title))
            .join(' / ')}
        </p>
      );
    default:
      return (
        <details>
          <summary>{string(item.title) || item.type}</summary>
          <pre>{print(item)}</pre>
        </details>
      );
  }
}

function CardBody({
  source,
  language,
  viewId,
}: {
  source: string;
  language: string;
  viewId?: string;
}) {
  const [stack, setStack] = useState<string[]>([]);
  const host = useCardHost();
  const [draft, setDraft] = useState<Record<string, Record<string, string>>>({});
  const [sent, setSubmitted] = useState(false);
  const receipt = useCardReceipt(viewId);
  const submitted = !!receipt || sent;
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState('');
  const [confirmation, setConfirmation] = useState<
    { prompt: string; run: () => Promise<void> } | undefined
  >();
  const busy = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const card = useMemo(() => {
    if (language === 'persona-card') {
      try {
        const view = cardView(JSON.parse(source));
        if (view) return { view };
      } catch {
        /* Partial fence. */
      }
      return { words: cardText(source) };
    }
    const parsed = checkCard(source);
    if ('problem' in parsed) return { words: parsed.fallback };
    const pages = record(parsed.raw.pages) ? parsed.raw.pages : {};
    const page = stack.at(-1);
    return { view: readView(page && Object.hasOwn(pages, page) ? pages[page] : parsed.raw) };
  }, [source, language, stack]);
  if (!card.view)
    return card.words ? (
      <p className="flow-card flow-lines">{card.words}</p>
    ) : (
      <pre>
        <code>{source}</code>
      </pre>
    );
  const view = card.view;
  const page = stack.at(-1) ?? '';
  const fields = view.sections
    .flatMap((s) => s.items)
    .filter(
      (it) => (it.type === 'field' || it.type === 'segmented') && typeof it.name === 'string',
    );
  const defaults = Object.fromEntries(fields.map((it) => [string(it.name), fieldValue(it)]));
  const onReceiptPage =
    !!receipt &&
    view.sections.some((s) =>
      s.items.some(
        (it) =>
          (record(it.action) && it.action.id === receipt.action) ||
          (record(it.button) && record(it.button.action) && it.button.action.id === receipt.action),
      ),
    );
  const values = { ...defaults, ...(onReceiptPage ? receipt.values : draft[page]) };
  async function invoke(call: () => void | Promise<void>, reply: boolean, bubbleError = false) {
    if (busy.current || (reply && submitted)) {
      if (bubbleError) throw new Error('卡片操作已处理');
      return;
    }
    busy.current = true;
    setSending(true);
    setFailure('');
    try {
      await call();
      if (reply) setSubmitted(true);
    } catch (e) {
      setFailure(e instanceof Error ? e.message : '操作未完成');
      if (bubbleError) throw e;
    } finally {
      busy.current = false;
      setSending(false);
    }
  }
  function act(action: Record<string, unknown>, chosen?: Record<string, string>) {
    if (record(action.push) && typeof action.push.page === 'string') {
      if (stack.length < 4) setStack([...stack, action.push.page]);
      return;
    }
    if (action.pop === true) {
      setStack(stack.slice(0, -1));
      return;
    }
    const target = typeof action.open === 'string' ? openTarget(action.open) : undefined;
    const text = string(action.reply);
    const reply = composeCardReply(
      {
        viewId: viewId ?? '',
        actionId: string(action.id),
        text,
        page,
        values: chosen ?? (action.submit === true ? values : {}),
      },
      Object.fromEntries(fields.map((f) => [string(f.name), string(f.label)])),
    );
    const send = host.onReply,
      open = host.onOpen;
    if (action.submit === true && !form.current?.reportValidity()) return;
    const call =
      target && open && (!host.canOpen || host.canOpen(target))
        ? () => invoke(() => open(target), false)
        : text && send && viewId
          ? () => invoke(() => send(reply), true)
          : undefined;
    if (!call) return;
    if (string(action.confirm)) setConfirmation({ prompt: string(action.confirm), run: call });
    else void call();
  }
  const displayItem = (item: CardItem, index: number) => {
    const key = string(item.key) || index;
    const action = record(item.action)
      ? item.action
      : record(item.button) && record(item.button.action)
        ? item.button.action
        : undefined;
    const label = string(item.title) || string(item.label) || string(item.text) || '查看';
    if (item.type === 'html')
      return (
        <CardHost
          key={key}
          {...host}
          onReply={
            host.onReply && !submitted && !sending
              ? (req) => invoke(() => host.onReply!(req), true, true)
              : undefined
          }
        >
          <HtmlPreview
            html={string(item.html)}
            title={string(item.title) || view.title}
            height={typeof item.height === 'number' ? item.height : undefined}
            componentKey={string(item.key)}
            viewId={viewId}
            page={page}
          />
        </CardHost>
      );
    if (item.type === 'field' || item.type === 'segmented') {
      const name = string(item.name);
      return (
        <CardField
          key={key}
          item={item}
          value={values[name] ?? fieldValue(item)}
          disabled={!name || !viewId || !host.onReply || submitted || sending}
          onChange={(v) => {
            setDraft((d) => ({ ...d, [page]: { ...d[page], [name]: v } }));
            if (item.type === 'segmented' && action) act(action, { [name]: v });
          }}
        />
      );
    }
    if (!action)
      return item.type === 'button' ? (
        <button key={key} type="button" disabled>
          {label}
        </button>
      ) : (
        <Item key={key} item={item} />
      );
    const push = record(action.push) && typeof action.push.page === 'string';
    const open = typeof action.open === 'string' ? openTarget(action.open) : undefined;
    const disabled =
      !!(action.reply && (!viewId || !host.onReply || submitted)) ||
      !!(open && (!host.onOpen || (host.canOpen && !host.canOpen(open)))) ||
      (action.pop === true && !stack.length) ||
      (push && stack.length >= 4) ||
      sending;
    return (
      <div key={key} data-tone={string(item.tone)}>
        {item.type !== 'button' && <Item item={item} />}
        <button type="button" disabled={disabled} onClick={() => act(action)}>
          {typeof document !== 'undefined' &&
          document.documentElement.lang.toLowerCase().startsWith('en')
            ? push
              ? 'View · ' + label
              : action.pop
                ? 'Back'
                : label
            : push
              ? '查看 · ' + label
              : action.pop
                ? '返回'
                : label}
        </button>
      </div>
    );
  };
  const hasReply = view.sections.some((s) =>
    s.items.some((it) => record(it.action) && !!it.action.reply),
  );
  return (
    <form
      ref={form}
      className="flow-card"
      data-testid="interactive-card"
      onSubmit={(e) => e.preventDefault()}
    >
      {!!stack.length && (
        <button type="button" onClick={() => setStack((current) => current.slice(0, -1))}>
          返回上一页
        </button>
      )}
      {view.title && <strong>{view.title}</strong>}
      {view.sections.map((s, i) => (
        <section key={i}>
          {s.title && <strong>{s.title}</strong>}
          {s.items.map(displayItem)}
          {s.footer && <small>{s.footer}</small>}
        </section>
      ))}
      {hasReply && (!viewId || !host.onReply) && <small>只读卡片，宿主未连接回复。</small>}
      {submitted && <p role="status">已提交</p>}
      {failure && <p role="alert">{failure}</p>}
      {confirmation && (
        <div role="group" aria-label="确认卡片操作">
          <p>{confirmation.prompt}</p>
          <button
            type="button"
            onClick={() => {
              setConfirmation(undefined);
              void confirmation.run();
            }}
          >
            确认
          </button>
          <button type="button" onClick={() => setConfirmation(undefined)}>
            取消
          </button>
        </div>
      )}
    </form>
  );
}
export function CompatibleCard(props: { source: string; language: string; viewId?: string }) {
  return <CardBody key={props.source} {...props} />;
}

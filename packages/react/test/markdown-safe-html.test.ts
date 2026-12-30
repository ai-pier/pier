import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const reactDir = resolve(import.meta.dirname, '..');

interface RenderHarness {
  renderRichText: (
    text: string,
    options?: { active?: boolean; withFileHandler?: boolean },
  ) => string;
  renderMathMarkdown: (text: string, options?: { withFileHandler?: boolean }) => string;
}

async function createRenderHarness(): Promise<{
  harness: RenderHarness;
  cleanup: () => Promise<void>;
}> {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-markdown-safe-html-'));
  const outFile = join(workDir, 'safe-html-harness.mjs');
  const contents = `
    import { renderToStaticMarkup } from 'react-dom/server';
    import Markdown, { defaultUrlTransform } from 'react-markdown';
    import remarkGfm from 'remark-gfm';
    import { RichText, FileLinkHandler } from './src/flow/RichText.tsx';
    import MathMarkdown from './src/flow/MathMarkdown.tsx';
    import { remarkSafeHtml } from './src/flow/rich-content/safe-html.ts';
    import { markdownTableComponents } from './src/flow/MarkdownTable.tsx';

    const noopOpen = () => {};

    export function renderRichText(text: string, options?: { active?: boolean; withFileHandler?: boolean }) {
      return renderToStaticMarkup(
        <RichText
          text={text}
          active={options?.active ?? false}
          onOpenFile={options?.withFileHandler ? noopOpen : undefined}
        />,
      );
    }

    export function renderMathMarkdown(text: string, options?: { withFileHandler?: boolean }) {
      const node = (
        <MathMarkdown
          source={text}
          components={{ ...markdownTableComponents }}
          urlTransform={defaultUrlTransform}
          extraRemarkPlugins={[remarkSafeHtml]}
        />
      );
      return renderToStaticMarkup(
        options?.withFileHandler ? (
          <FileLinkHandler.Provider value={noopOpen}>{node}</FileLinkHandler.Provider>
        ) : (
          node
        ),
      );
    }
  `;

  await build({
    stdin: { contents, resolveDir: reactDir, loader: 'tsx' },
    outfile: outFile,
    absWorkingDir: reactDir,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    banner: {
      js: `import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);`,
    },
  });

  const harness = (await import(pathToFileURL(outFile).href)) as RenderHarness;
  return {
    harness,
    cleanup: () => rm(workDir, { recursive: true, force: true }),
  };
}

test('RichText renders safe HTML allowlist tags while preserving generics and escaping unsafe markup', async (t) => {
  const { harness, cleanup } = await createRenderHarness();
  t.after(cleanup);

  await t.test(
    'renders GFM <details>/<summary> with lists, inline code, and file link chips',
    () => {
      const md = [
        '<details>',
        '<summary>代码核查依据</summary>',
        '',
        '- 弹窗表单（任务名称 + 归因依据）：[case-dialog.vue:23-35](file:///repo/src/case-dialog.vue#L23-L35)',
        '- 新建任务构造 `scope`（未填 `points`）：file:///repo/src/draft-state.ts#L76-L116',
        '',
        '</details>',
      ].join('\n');

      const html = harness.renderRichText(md, { withFileHandler: true });
      assert.match(html, /<details class="markdown-details"><summary>代码核查依据<\/summary><ul>/);
      assert.match(
        html,
        /data-testid="file-link-chip"[^>]*data-file-path="\/repo\/src\/case-dialog\.vue"/,
      );
      assert.match(
        html,
        /data-testid="file-link-chip"[^>]*data-file-path="\/repo\/src\/draft-state\.ts"/,
      );
      assert.match(html, /<code>scope<\/code>/);
      assert.doesNotMatch(html, /&lt;details&gt;/);
      assert.doesNotMatch(html, /&lt;\/details&gt;/);
      assert.doesNotMatch(html, /&lt;summary&gt;/);
    },
  );

  await t.test(
    'supports <details open>, compact/no-blank-line bodies, summary inline formatting, and nested or consecutive details',
    () => {
      const openAndInlineSummary = [
        '<details open><summary><b>1. 核查</b> `case-dialog.vue`</summary>',
        '- 第一条',
        '- 第二条',
        '</details>',
      ].join('\n');
      const html1 = harness.renderRichText(openAndInlineSummary);
      assert.match(
        html1,
        /<details class="markdown-details" open=""><summary><b>1\. 核查<\/b> <code>case-dialog\.vue<\/code><\/summary><ul>\s*<li>第一条<\/li>\s*<li>第二条<\/li>\s*<\/ul><\/details>/,
      );
      // Summary starting with "1. ..." must not turn into an <ol> inside <summary>.
      const numberedSummary =
        '<details>\n<summary>1. 第一步核查 `foo`</summary>\n\n说明\n\n</details>';
      const htmlNumbered = harness.renderRichText(numberedSummary);
      assert.match(
        htmlNumbered,
        /<details class="markdown-details"><summary>1\. 第一步核查 <code>foo<\/code><\/summary><p>说明<\/p><\/details>/,
      );
      assert.doesNotMatch(htmlNumbered, /<summary>.*<ol>/);

      const consecutiveAndNested = [
        '<details>',
        '<summary>外层</summary>',
        '',
        '<details>',
        '<summary>内层</summary>',
        '',
        '内部正文',
        '',
        '</details>',
        '',
        '</details>',
        '<details>',
        '<summary>第二个块</summary>',
        '',
        '第二段',
        '',
        '</details>',
        '收尾段落 **加粗**',
      ].join('\n');
      const html2 = harness.renderRichText(consecutiveAndNested);
      assert.match(
        html2,
        /<details class="markdown-details"><summary>外层<\/summary><details class="markdown-details"><summary>内层<\/summary><p>内部正文<\/p><\/details><\/details>\s*<details class="markdown-details"><summary>第二个块<\/summary><p>第二段<\/p><\/details>\s*<p>收尾段落 <strong>加粗<\/strong><\/p>/,
      );
    },
  );

  await t.test(
    'handles indented closing </details> after a list and code fences/spans containing literal </details>',
    () => {
      const indentedClose = '<details>\n<summary>列表折叠</summary>\n\n- 条目 1\n  </details>';
      const htmlIndented = harness.renderRichText(indentedClose);
      assert.match(
        htmlIndented,
        /<details class="markdown-details"><summary>列表折叠<\/summary><ul>\s*<li>条目 1<\/li>\s*<\/ul><\/details>/,
      );

      const fencedInside = [
        '<details>',
        '<summary>关于 `</summary>` 的代码</summary>',
        '```html',
        '<details><summary>fake</summary></details>',
        '```',
        '正文里的 `</details>` 不闭合',
        '</details>',
      ].join('\n');
      const htmlFenced = harness.renderRichText(fencedInside);
      assert.match(
        htmlFenced,
        /<details class="markdown-details"><summary>关于 <code>&lt;\/summary&gt;<\/code> 的代码<\/summary>/,
      );
      assert.match(htmlFenced, /<div class="flow-code">/);
      assert.match(htmlFenced, /正文里的 <code>&lt;\/details&gt;<\/code> 不闭合<\/p><\/details>/);
    },
  );

  await t.test(
    'keeps streaming unclosed <details> stable once <summary> closes, and rolls back lone unclosed <details>',
    () => {
      const streamingWithSummary = '<details>\n<summary>核查依据</summary>\n\n- 正在生成中';
      const htmlStreaming = harness.renderRichText(streamingWithSummary, { active: true });
      assert.match(
        htmlStreaming,
        /<details class="markdown-details"><summary>核查依据<\/summary><ul>\s*<li>正在生成中<\/li>\s*<\/ul><\/details>/,
      );

      const loneUnclosed = '<details> 标签用来创建折叠块。\n\n第二段';
      const htmlLone = harness.renderRichText(loneUnclosed);
      assert.doesNotMatch(htmlLone, /<details\b/);
      assert.match(htmlLone, /&lt;details&gt; 标签用来创建折叠块。/);
      assert.match(htmlLone, /<p>第二段<\/p>/);

      const unclosedSummary = '<details>\n<summary>正在输入标题\n\n后续段落';
      const htmlUnclosedSummary = harness.renderRichText(unclosedSummary, { active: true });
      assert.doesNotMatch(htmlUnclosedSummary, /<details\b/);
      assert.match(htmlUnclosedSummary, /&lt;details&gt;/);
      assert.match(htmlUnclosedSummary, /<p>后续段落<\/p>/);
    },
  );

  await t.test(
    'renders inline <br>, <sup>, <sub>, <kbd>, <mark>, and formatting tags inside paragraphs and tables',
    () => {
      const md = [
        '公式 H<sub>2</sub>O 与 x<sup>2</sup>，快捷键 <kbd>Cmd</kbd>+<kbd>K</kbd>，重点 <mark>**高亮**</mark>。',
        '',
        '| 字段 | 说明 |',
        '| --- | --- |',
        '| scope | 第一行<br>第二行<br />第三行 |',
      ].join('\n');
      const html = harness.renderRichText(md);
      assert.match(html, /H<sub>2<\/sub>O/);
      assert.match(html, /x<sup>2<\/sup>/);
      assert.match(html, /<kbd>Cmd<\/kbd>\+<kbd>K<\/kbd>/);
      assert.match(html, /<mark><strong>高亮<\/strong><\/mark>/);
      assert.match(html, /<td[^>]*>第一行<br\/>\s*第二行<br\/>\s*第三行<\/td>/);

      const unmatchedInline = '未闭合的 <kbd>Ctrl 与 <sub>2 保持原文';
      const htmlUnmatched = harness.renderRichText(unmatchedInline);
      assert.doesNotMatch(htmlUnmatched, /<kbd>/);
      assert.doesNotMatch(htmlUnmatched, /<sub>/);
      assert.match(htmlUnmatched, /&lt;kbd&gt;Ctrl 与 &lt;sub&gt;2 保持原文/);

      const crossingInline = '交叉 <sup>a<sub>b</sup> c';
      const htmlCrossing = harness.renderRichText(crossingInline);
      assert.match(htmlCrossing, /<sup>a&lt;sub&gt;b<\/sup> c/);
    },
  );

  await t.test('supports <details> inside blockquotes and list items', () => {
    const nestedInContainers = [
      '> <details>',
      '> <summary>引用折叠</summary>',
      '>',
      '> 引用内正文',
      '>',
      '> </details>',
      '',
      '- 条目',
      '',
      '  <details>',
      '  <summary>列表内折叠</summary>',
      '',
      '  列表内说明',
      '',
      '  </details>',
    ].join('\n');
    const html = harness.renderRichText(nestedInContainers);
    assert.match(
      html,
      /<blockquote>\s*<details class="markdown-details"><summary>引用折叠<\/summary><p>引用内正文<\/p><\/details>\s*<\/blockquote>/,
    );
    assert.match(
      html,
      /<li>\s*<p>条目<\/p>\s*<details class="markdown-details"><summary>列表内折叠<\/summary><p>列表内说明<\/p><\/details>\s*<\/li>/,
    );
  });

  await t.test(
    'preserves TypeScript generics and JSX tags verbatim and blocks XSS/disallowed attributes',
    () => {
      const md = [
        '泛型 `Map<K, V>` 与正文 Array<string>、Promise<Record<string, number>>、<MyComponent prop="1" />。',
        '',
        '<script>alert(1)</script>',
        '',
        '<img src="x" onerror="alert(1)" />',
        '',
        '<details onclick="alert(1)"><summary>bad</summary>',
        '',
        '内容',
        '',
        '</details>',
        '',
        '<details open onmouseover="alert(1)"><summary>bad2</summary></details>',
        '',
        '<details>',
        '<summary><script>alert(2)</script>安全标题</summary>',
        '',
        '<a href="javascript:alert(3)">evil</a> 和 <kbd onclick="alert(4)">X</kbd>',
        '',
        '</details>',
      ].join('\n');

      const html = harness.renderRichText(md);
      // Generics and custom component names are preserved verbatim (never stripped).
      assert.match(html, /Array&lt;string&gt;/);
      assert.match(html, /Promise&lt;Record&lt;string, number&gt;&gt;/);
      assert.match(
        html,
        /&lt;MyComponent prop=&quot;1&quot; \/&gt;|&lt;MyComponent prop="1" \/&gt;/,
      );
      // Dangerous tags and attributes never render as live HTML elements or attributes.
      assert.doesNotMatch(html, /<script\b/i);
      assert.doesNotMatch(html, /<img\b/i);
      assert.doesNotMatch(html, /<a\b/i);
      assert.doesNotMatch(html, /<[^>]*\son[a-z]+\s*=/i);
      assert.match(html, /&lt;details onclick=&quot;alert\(1\)&quot;&gt;/);
      assert.match(html, /&lt;details open onmouseover=&quot;alert\(1\)&quot;&gt;/);
      assert.match(html, /&lt;a href=&quot;javascript:alert\(3\)&quot;&gt;evil&lt;\/a&gt;/);
      // The valid <details> still renders safely while escaping the unsafe tags inside it.
      assert.match(
        html,
        /<details class="markdown-details"><summary>&lt;script&gt;alert\(2\)&lt;\/script&gt;安全标题<\/summary>/,
      );
      assert.match(html, /&lt;kbd onclick=&quot;alert\(4\)&quot;&gt;X&lt;\/kbd&gt;/);
    },
  );

  await t.test('works inside MathMarkdown alongside KaTeX MathML output', () => {
    const md =
      '<details>\n<summary>推导 $a^2 + b^2 = c^2$</summary>\n\n结果 $E = mc^2$<br>单位 J\n\n</details>';
    const html = harness.renderMathMarkdown(md);
    assert.match(html, /<details class="markdown-details"><summary>推导 .*<math[\s>]/);
    assert.match(html, /<br\/>\s*单位 J/);
    assert.match(html, /<\/details>/);
  });
});

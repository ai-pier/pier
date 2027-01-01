import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const reactDir = resolve(import.meta.dirname, '..');

async function createAlertHarness(): Promise<{
  renderRichText: (text: string) => string;
  splitCarouselSlides: (source: string) => string[];
  cleanup: () => Promise<void>;
}> {
  const workDir = await mkdtemp(join(tmpdir(), 'pier-md-alerts-'));
  const outFile = join(workDir, 'alerts-harness.mjs');
  await build({
    stdin: {
      contents: `
        import { renderToStaticMarkup } from 'react-dom/server';
        import { RichText } from './src/flow/RichText.tsx';
        export { splitCarouselSlides } from './src/flow/MarkdownCarousel.tsx';
        export function renderRichText(text: string) {
          return renderToStaticMarkup(<RichText text={text} active={false} />);
        }
      `,
      resolveDir: reactDir,
      loader: 'tsx',
    },
    outfile: outFile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    banner: {
      js: "import { createRequire as __pierCreateRequire } from 'node:module'; const require = __pierCreateRequire(import.meta.url);",
    },
  });
  const mod = (await import(pathToFileURL(outFile).href)) as {
    renderRichText: (text: string) => string;
    splitCarouselSlides: (source: string) => string[];
  };
  return {
    renderRichText: mod.renderRichText,
    splitCarouselSlides: mod.splitCarouselSlides,
    cleanup: () => rm(workDir, { recursive: true, force: true }),
  };
}

test('RichText renders all 5 GitHub Alerts with styled callout markup, strips [!TYPE], and preserves ordinary blockquotes', async (t) => {
  const { renderRichText, cleanup } = await createAlertHarness();
  t.after(cleanup);

  const cases = [
    ['NOTE', 'note', 'Note'],
    ['TIP', 'tip', 'Tip'],
    ['IMPORTANT', 'important', 'Important'],
    ['WARNING', 'warning', 'Warning'],
    ['CAUTION', 'caution', 'Caution'],
  ] as const;

  for (const [marker, alertType, title] of cases) {
    const html = renderRichText(`> [!${marker}]\n> Body text for ${alertType}.\n>\n> Second line.`);
    assert.ok(
      html.includes(`data-alert-type="${alertType}"`),
      `expected data-alert-type="${alertType}" in: ${html}`,
    );
    assert.ok(html.includes('markdown-alert-title'), `expected alert title wrapper in: ${html}`);
    assert.ok(
      html.includes(`<span>${title}</span>`),
      `expected alert title "${title}" in: ${html}`,
    );
    assert.ok(html.includes(`Body text for ${alertType}.`), `expected body text in: ${html}`);
    assert.ok(!html.includes(`[!${marker}]`), `raw [!${marker}] marker must not leak into HTML`);
  }

  // Same-line marker + body works too
  const inlineHtml = renderRichText('> [!NOTE] Single-line proposal note.');
  assert.ok(inlineHtml.includes('data-alert-type="note"'));
  assert.ok(inlineHtml.includes('Single-line proposal note.'));
  assert.ok(!inlineHtml.includes('[!NOTE]'));

  // Plain blockquote stays a plain blockquote
  const plainHtml = renderRichText('> Ordinary quote without alert tag.');
  assert.ok(plainHtml.includes('<blockquote>'));
  assert.ok(!plainHtml.includes('markdown-alert'));
});

test('splitCarouselSlides splits slides cleanly on HTML slide comments and trims empties', async (t) => {
  const { splitCarouselSlides, cleanup } = await createAlertHarness();
  t.after(cleanup);
  const src = [
    '![Slide 1](/tmp/a.png)',
    '<!-- slide -->',
    '![Slide 2](/tmp/b.png)',
    '<!--   SLIDE   -->',
    '![Slide 3](/tmp/c.png)',
  ].join('\n');
  assert.deepEqual(splitCarouselSlides(src), [
    '![Slide 1](/tmp/a.png)',
    '![Slide 2](/tmp/b.png)',
    '![Slide 3](/tmp/c.png)',
  ]);
});

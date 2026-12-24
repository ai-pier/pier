import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const CSS_ROOTS = ['apps/web/src', 'packages/react/src', 'packages/vue/src', 'plugins'];
const TS_ROOTS = ['apps/web/src', 'packages/react/src', 'packages/vue/src', 'plugins'];
const SHOWCASE_PREFIX = 'apps/web/src/docs-site/';

/** Documented public override hooks that consumers may define on host containers. */
const PUBLIC_OVERRIDE_HOOKS = new Set([
  '--pier-embed-body-max-height',
  '--pier-user-fill',
  '--pier-header-action-ink',
]);

/**
 * Isolated HTML / webpage preview iframe canvases that intentionally default
 * to a light browser document canvas because arbitrary rendered HTML assumes
 * a white page background unless it declares dark-mode styles itself.
 */
const ALLOWED_HTML_IFRAME_CANVAS_SELECTORS: ReadonlyArray<{
  file: string;
  selectorPattern: RegExp;
}> = [
  {
    file: 'packages/react/src/artifact-preview.css',
    selectorPattern: /\.pier-artifact-(?:html-stage|iframe)\b/,
  },
  {
    file: 'packages/react/src/flow.css',
    selectorPattern: /\.flow-html\s+iframe\b/,
  },
  {
    file: 'plugins/preview/src/web/style.css',
    selectorPattern: /\.pv-(?:frame-wrap|sandbox-iframe)\b/,
  },
];

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function collectFiles(roots: readonly string[], extPattern: RegExp): string[] {
  const out: string[] = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const rel of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
      const normalized = join(root, rel).replaceAll('\\', '/');
      if (
        normalized.includes('/node_modules/') ||
        normalized.includes('/dist/') ||
        normalized.startsWith(SHOWCASE_PREFIX)
      ) {
        continue;
      }
      if (extPattern.test(normalized)) out.push(normalized);
    }
  }
  return out.sort();
}

function extractCustomPropertyDefs(css: string): Set<string> {
  const defs = new Set<string>();
  const stripped = stripCssComments(css);
  for (const match of stripped.matchAll(/(?:^|[{;\s])(--[a-zA-Z0-9_-]+)\s*:/gm)) {
    defs.add(match[1]!);
  }
  return defs;
}

function findUndefinedVarUsages(
  file: string,
  css: string,
  knownDefs: ReadonlySet<string>,
): string[] {
  const issues: string[] = [];
  const lines = stripCssComments(css).split('\n');
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      const name = match[1]!;
      if (!knownDefs.has(name) && !PUBLIC_OVERRIDE_HOOKS.has(name)) {
        issues.push(`${file}:${index + 1}: undefined CSS variable ${name} -> ${line.trim()}`);
      }
    }
  });
  return issues;
}

const WHITE_BG_RE =
  /(?:^|;|\s)(?:background|background-color)\s*:\s*[^;{}]*(?:#fff(?:fff)?\b|\bwhite\b|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))/i;

function findHardcodedWhiteBackgrounds(file: string, css: string): string[] {
  const issues: string[] = [];
  const stripped = stripCssComments(css);
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of stripped.matchAll(blockRe)) {
    const selector = match[1]!.trim();
    const body = match[2]!;
    const blockStartLine = stripped.slice(0, match.index ?? 0).split('\n').length;
    const isAllowedIframeCanvas = ALLOWED_HTML_IFRAME_CANVAS_SELECTORS.some(
      (entry) => entry.file === file && entry.selectorPattern.test(selector),
    );
    if (isAllowedIframeCanvas) continue;

    const bodyLines = body.split('\n');
    bodyLines.forEach((rawLine, offset) => {
      const line = rawLine.trim();
      if (!line || line.startsWith('--')) return;
      if (/var\(|light-dark\(|color-mix\(/i.test(line)) return;
      if (WHITE_BG_RE.test(line)) {
        issues.push(
          `${file}:${blockStartLine + offset}: hardcoded white background in "${selector.replace(/\s+/g, ' ')}" -> ${line}`,
        );
      }
    });
  }
  return issues;
}

function findWhiteTextOnAccent(file: string, css: string): string[] {
  const issues: string[] = [];
  const stripped = stripCssComments(css);
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of stripped.matchAll(blockRe)) {
    const selector = match[1]!.trim();
    const body = match[2]!;
    const usesAccentBg =
      /(?:^|;|\s)(?:background|background-color)\s*:\s*var\(\s*--(?:accent|pier-accent)\b/.test(
        body,
      );
    const usesHardcodedWhiteInk = /(?:^|;|\s)color\s*:\s*(?:#fff(?:fff)?|white)\s*(?:;|$)/im.test(
      body,
    );
    if (usesAccentBg && usesHardcodedWhiteInk) {
      const line = stripped.slice(0, match.index ?? 0).split('\n').length;
      issues.push(
        `${file}:${line}: hardcoded white text on var(--accent) in "${selector.replace(/\s+/g, ' ')}" (use var(--ink-inverse) for dark mode)`,
      );
    }
  }
  return issues;
}

test('dark-mode CSS guard helpers catch undefined vars, hardcoded white bars, and white-on-accent buttons', () => {
  const known = new Set(['--bg-elevated', '--accent', '--ink-inverse']);
  assert.equal(
    findUndefinedVarUsages('bad.css', '.bar { background: var(--surface, #fff); }', known).length,
    1,
  );
  assert.equal(
    findUndefinedVarUsages('good.css', '.bar { background: var(--bg-elevated); }', known).length,
    0,
  );
  assert.equal(findHardcodedWhiteBackgrounds('bad.css', '.bar { background: #ffffff; }').length, 1);
  assert.equal(
    findHardcodedWhiteBackgrounds('good.css', '.bar { background: light-dark(#ffffff, #191d26); }')
      .length,
    0,
  );
  assert.equal(
    findWhiteTextOnAccent('bad.css', '.btn { background: var(--accent); color: #fff; }').length,
    1,
  );
  assert.equal(
    findWhiteTextOnAccent(
      'good.css',
      '.btn { background: var(--accent); color: var(--ink-inverse); }',
    ).length,
    0,
  );
});

test('host design-system.css defines complete light/dark parity including root --pier-* tokens', () => {
  const ds = stripCssComments(readFileSync('apps/web/src/design-system.css', 'utf8'));
  const lightMatch = ds.match(/:root,\s*\[data-theme='light'\]\s*\{([\s\S]*?)\}/);
  const darkMatch = ds.match(/\[data-theme='dark'\]\s*\{([\s\S]*?)\}/);
  assert.ok(lightMatch, 'expected :root, [data-theme="light"] block in design-system.css');
  assert.ok(darkMatch, 'expected [data-theme="dark"] block in design-system.css');

  assert.match(lightMatch[1]!, /color-scheme\s*:\s*light\s*;/);
  assert.match(darkMatch[1]!, /color-scheme\s*:\s*dark\s*;/);

  const lightVars = extractCustomPropertyDefs(lightMatch[1]!);
  const darkVars = extractCustomPropertyDefs(darkMatch[1]!);

  const requiredRootPierTokens = [
    '--pier-surface',
    '--pier-surface-elevated',
    '--pier-hover-fill',
    '--pier-border-strong',
    '--pier-accent',
    '--pier-accent-fg',
    '--pier-overlay',
    '--pier-danger',
    '--pier-danger-bg',
    '--pier-danger-border',
    '--pier-warning',
    '--pier-warning-bg',
    '--pier-warning-border',
    '--pier-success',
    '--pier-success-bg',
    '--pier-info',
    '--pier-info-bg',
  ];
  for (const token of requiredRootPierTokens) {
    assert.ok(lightVars.has(token), `missing ${token} in light theme root`);
    assert.ok(darkVars.has(token), `missing ${token} in dark theme root`);
  }

  const missingInDark = [...lightVars].filter(
    (name) =>
      !darkVars.has(name) &&
      !/^--(?:radius|font|pier-font|pier-mono|pier-radius|pier-preset-user-(?:radius|padding))/.test(
        name,
      ),
  );
  assert.deepEqual(missingInDark, [], `tokens defined in light theme but missing in dark theme`);
});

test('workbench and official plugin CSS has zero undefined variables, hardcoded white surfaces, or white-on-accent text', () => {
  const cssFiles = collectFiles(CSS_ROOTS, /\.css$/i);
  const tsFiles = collectFiles(TS_ROOTS, /\.(?:[cm]?[jt]sx?|vue)$/i);
  assert.ok(cssFiles.length > 0, 'expected CSS files to scan');

  const knownDefs = new Set<string>();
  for (const file of cssFiles) {
    for (const def of extractCustomPropertyDefs(readFileSync(file, 'utf8'))) {
      knownDefs.add(def);
    }
  }
  for (const file of tsFiles) {
    const src = readFileSync(file, 'utf8');
    for (const match of src.matchAll(/['"`](--[a-zA-Z0-9_-]+)['"`]/g)) {
      knownDefs.add(match[1]!);
    }
  }

  const undefinedIssues: string[] = [];
  const whiteBgIssues: string[] = [];
  const accentInkIssues: string[] = [];
  const unsafeWhiteFallbackIssues: string[] = [];

  const ds = stripCssComments(readFileSync('apps/web/src/design-system.css', 'utf8'));
  const rootMatch = ds.match(/:root,\s*\[data-theme='light'\]\s*\{([\s\S]*?)\}/);
  const darkMatch = ds.match(/\[data-theme='dark'\]\s*\{([\s\S]*?)\}/);
  const rootLightDefs = extractCustomPropertyDefs(rootMatch?.[1] ?? '');
  const rootDarkDefs = extractCustomPropertyDefs(darkMatch?.[1] ?? '');

  for (const file of cssFiles) {
    const css = readFileSync(file, 'utf8');
    undefinedIssues.push(...findUndefinedVarUsages(file, css, knownDefs));
    whiteBgIssues.push(...findHardcodedWhiteBackgrounds(file, css));
    accentInkIssues.push(...findWhiteTextOnAccent(file, css));

    const localDefs = extractCustomPropertyDefs(css);
    const lines = stripCssComments(css).split('\n');
    lines.forEach((line, index) => {
      for (const match of line.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*,\s*([^)]+)\)/g)) {
        const [, name, fallback] = match;
        if (
          /#fff(?:fff)?\b|\bwhite\b/i.test(fallback!) &&
          !/light-dark\(/i.test(fallback!) &&
          !(rootLightDefs.has(name!) && rootDarkDefs.has(name!)) &&
          !localDefs.has(name!)
        ) {
          unsafeWhiteFallbackIssues.push(
            `${file}:${index + 1}: var(${name}, ${fallback!.trim()}) has white fallback but ${name} is not defined in host light+dark root or local stylesheet`,
          );
        }
      }
    });
  }

  assert.deepEqual(undefinedIssues, [], 'Undefined CSS variables detected');
  assert.deepEqual(whiteBgIssues, [], 'Hardcoded white backgrounds detected');
  assert.deepEqual(accentInkIssues, [], 'Hardcoded white text on var(--accent) detected');
  assert.deepEqual(
    unsafeWhiteFallbackIssues,
    [],
    'Unsafe white fallbacks on non-root CSS variables detected',
  );
});

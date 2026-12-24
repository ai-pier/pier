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

interface CssDeclaration {
  selector: string;
  raw: string;
  normalized: string;
  line: number;
}

interface CssVarCall {
  name: string;
  fallback: string | null;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
}

function collectFiles(
  roots: readonly string[],
  extPattern: RegExp,
  excludeTests = false,
): string[] {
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
      if (excludeTests && (normalized.includes('/test/') || /\.test\./i.test(normalized))) {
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

/**
 * Extract ONLY real runtime CSS custom property writes from TS/TSX/Vue sources:
 * - `style.setProperty('--foo', ...)`
 * - inline style object keys `{ '--foo': ... }`
 * Excludes CLI flags (e.g. `'--status'`, `'--root'`) that would otherwise pollute knownDefs.
 */
function extractJsCssVarDefs(src: string): Set<string> {
  const defs = new Set<string>();
  for (const match of src.matchAll(/setProperty\(\s*['"`](--[a-zA-Z0-9_-]+)['"`]/g)) {
    defs.add(match[1]!);
  }
  for (const match of src.matchAll(/['"`](--[a-zA-Z0-9_-]+)['"`]\s*:/g)) {
    defs.add(match[1]!);
  }
  return defs;
}

/** Parse semicolon-delimited CSS declarations across multiline rule bodies. */
function parseDeclarations(css: string): CssDeclaration[] {
  const stripped = stripCssComments(css);
  const declarations: CssDeclaration[] = [];
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;

  for (const match of stripped.matchAll(blockRe)) {
    const selector = match[1]!.replace(/\s+/g, ' ').trim();
    const body = match[2]!;
    const bodyStart = (match.index ?? 0) + match[1]!.length + 1;

    let cursor = 0;
    let depth = 0;
    for (let i = 0; i <= body.length; i += 1) {
      const ch = body[i];
      if (ch === '(') depth += 1;
      else if (ch === ')' && depth > 0) depth -= 1;

      if ((ch === ';' && depth === 0) || i === body.length) {
        const segment = body.slice(cursor, i);
        const leadingWs = segment.length - segment.trimStart().length;
        const raw = segment.trim();
        if (raw) {
          const line = stripped.slice(0, bodyStart + cursor + leadingWs).split('\n').length;
          declarations.push({
            selector,
            raw,
            normalized: raw.replace(/\s+/g, ' '),
            line,
          });
        }
        cursor = i + 1;
      }
    }
  }
  return declarations;
}

/** Balanced-parenthesis extractor for all `var(--name[, fallback])` calls, including nested/multiline ones. */
function extractVarCalls(text: string): CssVarCall[] {
  const calls: CssVarCall[] = [];
  const re = /var\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const openIdx = match.index + 3;
    let depth = 1;
    let commaIdx = -1;
    let closeIdx = -1;
    for (let i = openIdx + 1; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      } else if (ch === ',' && depth === 1 && commaIdx === -1) {
        commaIdx = i;
      }
    }
    if (closeIdx === -1) continue;
    const rawName = (
      commaIdx === -1 ? text.slice(openIdx + 1, closeIdx) : text.slice(openIdx + 1, commaIdx)
    ).trim();
    if (/^--[a-zA-Z0-9_-]+$/.test(rawName)) {
      const fallback = commaIdx === -1 ? null : text.slice(commaIdx + 1, closeIdx).trim();
      calls.push({ name: rawName, fallback });
    }
  }
  return calls;
}

const WHITE_COLOR_RE = /#fff(?:fff)?\b|\bwhite\b|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)/i;
const BG_PROP_RE = /^(?:background|background-color)\s*:/i;

function findUndefinedVarUsages(
  file: string,
  css: string,
  knownDefs: ReadonlySet<string>,
): string[] {
  const issues: string[] = [];
  for (const decl of parseDeclarations(css)) {
    for (const call of extractVarCalls(decl.normalized)) {
      if (!knownDefs.has(call.name) && !PUBLIC_OVERRIDE_HOOKS.has(call.name)) {
        issues.push(
          `${file}:${decl.line}: undefined CSS variable ${call.name} -> ${decl.normalized}`,
        );
      }
    }
  }
  return issues;
}

function findHardcodedWhiteBackgrounds(file: string, css: string): string[] {
  const issues: string[] = [];
  for (const decl of parseDeclarations(css)) {
    if (decl.normalized.startsWith('--')) continue;
    if (!BG_PROP_RE.test(decl.normalized)) continue;
    const isAllowedIframeCanvas = ALLOWED_HTML_IFRAME_CANVAS_SELECTORS.some(
      (entry) => entry.file === file && entry.selectorPattern.test(decl.selector),
    );
    if (isAllowedIframeCanvas) continue;
    if (/var\(|light-dark\(|color-mix\(/i.test(decl.normalized)) continue;
    if (WHITE_COLOR_RE.test(decl.normalized)) {
      issues.push(
        `${file}:${decl.line}: hardcoded white background in "${decl.selector}" -> ${decl.normalized}`,
      );
    }
  }
  return issues;
}

function findUnsafeWhiteFallbacks(
  file: string,
  css: string,
  rootLightDefs: ReadonlySet<string>,
  rootDarkDefs: ReadonlySet<string>,
): string[] {
  const issues: string[] = [];
  const localDefs = extractCustomPropertyDefs(css);
  for (const decl of parseDeclarations(css)) {
    for (const call of extractVarCalls(decl.normalized)) {
      if (!call.fallback) continue;
      if (
        WHITE_COLOR_RE.test(call.fallback) &&
        !/light-dark\(/i.test(call.fallback) &&
        !(rootLightDefs.has(call.name) && rootDarkDefs.has(call.name)) &&
        !localDefs.has(call.name)
      ) {
        issues.push(
          `${file}:${decl.line}: var(${call.name}, ${call.fallback}) has white fallback but ${call.name} is not defined in host light+dark root or local stylesheet`,
        );
      }
    }
  }
  return issues;
}

function findWhiteTextOnAccent(file: string, css: string): string[] {
  const issues: string[] = [];
  const stripped = stripCssComments(css);
  const blockRe = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of stripped.matchAll(blockRe)) {
    const selector = match[1]!.replace(/\s+/g, ' ').trim();
    const body = match[2]!.replace(/\s+/g, ' ');
    const usesAccentBg =
      /(?:^|;|\s)(?:background|background-color)\s*:\s*var\(\s*--(?:accent|pier-accent)\b/.test(
        body,
      );
    const usesHardcodedWhiteInk = /(?:^|;|\s)color\s*:\s*(?:#fff(?:fff)?|white)\s*(?:;|$)/i.test(
      body,
    );
    if (usesAccentBg && usesHardcodedWhiteInk) {
      const line = stripped.slice(0, match.index ?? 0).split('\n').length;
      issues.push(
        `${file}:${line}: hardcoded white text on var(--accent) in "${selector}" (use var(--ink-inverse) for dark mode)`,
      );
    }
  }
  return issues;
}

test('dark-mode CSS guard helpers catch multiline declarations, rgb(255,255,255) fallbacks, CLI flag noise, and white-on-accent buttons', () => {
  const known = new Set(['--bg-elevated', '--accent', '--ink-inverse']);
  const rootLight = new Set(['--bg-elevated']);
  const rootDark = new Set(['--bg-elevated']);

  // Single-line and Prettier-wrapped multiline undefined vars & fallbacks
  assert.equal(
    findUndefinedVarUsages(
      'bad.css',
      '.bar {\n  background: var(\n    --surface,\n    #fff\n  );\n}',
      known,
    ).length,
    1,
  );
  assert.equal(
    findUndefinedVarUsages(
      'good.css',
      '.bar {\n  background: var(\n    --bg-elevated\n  );\n}',
      known,
    ).length,
    0,
  );

  // Prettier-wrapped multiline hardcoded white background and rgb(255, 255, 255)
  assert.equal(
    findHardcodedWhiteBackgrounds('bad.css', '.bar {\n  background:\n    #ffffff;\n}').length,
    1,
  );
  assert.equal(
    findHardcodedWhiteBackgrounds(
      'bad.css',
      '.bar {\n  background-color:\n    rgb(255, 255, 255);\n}',
    ).length,
    1,
  );
  assert.equal(
    findHardcodedWhiteBackgrounds(
      'good.css',
      '.bar {\n  background:\n    light-dark(#ffffff, #191d26);\n}',
    ).length,
    0,
  );

  // Multiline var() with nested rgb(255, 255, 255) fallback on non-root var
  assert.equal(
    findUnsafeWhiteFallbacks(
      'bad.css',
      '.bar {\n  background: var(\n    --scoped-only,\n    rgb(255, 255, 255)\n  );\n}',
      rootLight,
      rootDark,
    ).length,
    1,
  );
  assert.equal(
    findUnsafeWhiteFallbacks(
      'good.css',
      '.bar {\n  background: var(\n    --bg-elevated,\n    rgb(255, 255, 255)\n  );\n}',
      rootLight,
      rootDark,
    ).length,
    0,
  );

  // CLI flag strings must NEVER pollute JS CSS custom property extraction
  const jsDefs = extractJsCssVarDefs(`
    const flags = ['--status', '--root', '--title', '--surface'];
    el.style.setProperty('--pier-vv-height', '100px');
    const style = { '--session-depth': 2 };
  `);
  assert.equal(jsDefs.has('--status'), false);
  assert.equal(jsDefs.has('--surface'), false);
  assert.equal(jsDefs.has('--pier-vv-height'), true);
  assert.equal(jsDefs.has('--session-depth'), true);

  // White text on var(--accent)
  assert.equal(
    findWhiteTextOnAccent(
      'bad.css',
      '.btn {\n  background:\n    var(--accent);\n  color:\n    #fff;\n}',
    ).length,
    1,
  );
  assert.equal(
    findWhiteTextOnAccent(
      'good.css',
      '.btn {\n  background: var(--accent);\n  color: var(--ink-inverse);\n}',
    ).length,
    0,
  );
});

test('host design-system.css and standalone preset entrypoints define complete light/dark root parity', () => {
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
    '--pier-sidebar-surface',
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
  assert.deepEqual(missingInDark, [], 'tokens defined in light theme but missing in dark theme');

  // Standalone entrypoints (e.g. /vue/ preview that loads @ai-pier/vue/styles.css without design-system.css)
  const flowContent = stripCssComments(readFileSync('packages/react/src/flow-content.css', 'utf8'));
  const flowDarkRoot = flowContent.match(
    /:where\(:root\[data-theme='dark'\],\s*:root\[data-pier-theme='dark'\]\)\s*\{([\s\S]*?)\}/,
  );
  assert.ok(
    flowDarkRoot,
    'packages/react/src/flow-content.css must define :where(:root[data-theme="dark"], :root[data-pier-theme="dark"]) preset overrides',
  );
  const flowDarkVars = extractCustomPropertyDefs(flowDarkRoot[1]!);
  assert.ok(
    flowDarkVars.has('--pier-preset-canvas'),
    'missing dark --pier-preset-canvas in flow-content.css',
  );
  assert.ok(
    flowDarkVars.has('--pier-preset-user-fill'),
    'missing dark --pier-preset-user-fill in flow-content.css',
  );

  const vuePreview = stripCssComments(readFileSync('apps/web/src/vue-preview.css', 'utf8'));
  assert.match(vuePreview, /\[data-theme='dark'\]\s*\{[^}]*color-scheme\s*:\s*dark\s*;/);
});

test('workbench and official plugin CSS has zero undefined variables, hardcoded white surfaces, unsafe white fallbacks, or white-on-accent text', () => {
  const cssFiles = collectFiles(CSS_ROOTS, /\.css$/i, true);
  const tsFiles = collectFiles(TS_ROOTS, /\.(?:[cm]?[jt]sx?|vue)$/i, true);
  assert.ok(cssFiles.length > 0, 'expected CSS files to scan');

  const knownDefs = new Set<string>();
  for (const file of cssFiles) {
    for (const def of extractCustomPropertyDefs(readFileSync(file, 'utf8'))) {
      knownDefs.add(def);
    }
  }
  for (const file of tsFiles) {
    for (const def of extractJsCssVarDefs(readFileSync(file, 'utf8'))) {
      knownDefs.add(def);
    }
  }

  const ds = stripCssComments(readFileSync('apps/web/src/design-system.css', 'utf8'));
  const rootMatch = ds.match(/:root,\s*\[data-theme='light'\]\s*\{([\s\S]*?)\}/);
  const darkMatch = ds.match(/\[data-theme='dark'\]\s*\{([\s\S]*?)\}/);
  const rootLightDefs = extractCustomPropertyDefs(rootMatch?.[1] ?? '');
  const rootDarkDefs = extractCustomPropertyDefs(darkMatch?.[1] ?? '');

  const undefinedIssues: string[] = [];
  const whiteBgIssues: string[] = [];
  const accentInkIssues: string[] = [];
  const unsafeWhiteFallbackIssues: string[] = [];

  for (const file of cssFiles) {
    const css = readFileSync(file, 'utf8');
    undefinedIssues.push(...findUndefinedVarUsages(file, css, knownDefs));
    whiteBgIssues.push(...findHardcodedWhiteBackgrounds(file, css));
    accentInkIssues.push(...findWhiteTextOnAccent(file, css));
    unsafeWhiteFallbackIssues.push(
      ...findUnsafeWhiteFallbacks(file, css, rootLightDefs, rootDarkDefs),
    );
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

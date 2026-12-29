import { posix } from 'node:path';

export const PUBLIC_REPO_BLOB_BASE = 'https://github.com/ai-pier/pier/blob/main/';

const EXTERNAL_OR_FRAGMENT_SCHEME = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;
const OVERLAY_IMAGE_REL_PATTERN = /^(?:\.\/|\.\.\/)*images\/(.+)$/;
const OVERLAY_DOC_REL_PATTERN = /^(?:\.\/)?([a-z0-9]+(?:-[a-z0-9]+)*)(\.en)?\.md$/;

export function formatStaticPath(basePrefix, relPath) {
  const normalizedBase = basePrefix.endsWith('/') ? basePrefix : `${basePrefix}/`;
  return `${normalizedBase}${relPath.replace(/^\/+/, '')}`;
}

/**
 * Map canonical repository doc paths (e.g. `docs/plugins.md`, `docs/architecture.md`,
 * `examples/README.md`, `packages/hub/README.md`) to their published static `/docs/*`
 * relative paths so relative links resolve cleanly and preserve language boundaries.
 */
export function buildPublishedRepoPathMap(builtinDocSources, docsBundle) {
  const map = new Map();
  const add = (repoPath, lang, publishedRelPath) => {
    const normalized = posix.normalize(repoPath).replace(/^\.\//, '');
    const entry = map.get(normalized) ?? {};
    entry[lang] = publishedRelPath;
    map.set(normalized, entry);
  };

  for (const [slug, files] of Object.entries(builtinDocSources)) {
    if (!Object.hasOwn(docsBundle, slug)) continue;
    if (files?.zh) add(files.zh, 'zh', `docs/${slug}.md`);
    if (files?.en) add(files.en, 'en', `docs/${slug}.en.md`);
  }
  return map;
}

/**
 * Build a lookup of all built-in doc repo paths and slug filenames (including hidden
 * built-in docs) so overlay docs referencing built-in markdown files resolve to
 * published static docs when visible or canonical public GitHub URLs when hidden.
 */
export function buildBuiltinDocLookup(builtinDocSources = {}) {
  const byRepoPath = new Map();
  const bySlugFile = new Map();
  const addRepoPath = (repoPath, target) => {
    const normalized = posix.normalize(repoPath).replace(/^\.\//, '');
    if (!byRepoPath.has(normalized)) byRepoPath.set(normalized, target);
  };

  for (const [slug, files] of Object.entries(builtinDocSources)) {
    if (files?.zh) {
      const zhTarget = { slug, lang: 'zh', repoPath: files.zh };
      addRepoPath(files.zh, zhTarget);
      bySlugFile.set(`${slug}.md`, zhTarget);
    }
    if (files?.en) {
      const enTarget = { slug, lang: 'en', repoPath: files.en };
      addRepoPath(files.en, enTarget);
      bySlugFile.set(`${slug}.en.md`, enTarget);
    }
  }
  return { byRepoPath, bySlugFile };
}

function splitUrlSuffix(rawUrl) {
  const match = /^([^?#]*)(.*)$/.exec(rawUrl);
  return {
    pathPart: match ? match[1] : rawUrl,
    suffix: match ? match[2] : '',
  };
}

export function rewriteStaticMarkdownUrl(rawUrl, ctx) {
  const trimmed = rawUrl.trim();
  if (!trimmed || EXTERNAL_OR_FRAGMENT_SCHEME.test(trimmed)) return rawUrl;

  const { pathPart, suffix } = splitUrlSuffix(trimmed);
  if (!pathPart) return rawUrl;

  const {
    basePrefix,
    lang,
    sourceRepoPath,
    publishedByRepoPath,
    builtinDocLookup,
    docsBundle,
    emitIntegrationAlias,
  } = ctx;

  if (pathPart.startsWith('/')) {
    const hasBasePrefix = basePrefix !== '/' && pathPart.startsWith(basePrefix);
    const siteRel = hasBasePrefix ? pathPart.slice(basePrefix.length) : pathPart.slice(1);
    const rootDocMatch = /^docs\/([a-z0-9]+(?:-[a-z0-9]+)*)(\.en)?\.md$/.exec(siteRel);
    if (rootDocMatch) {
      const slug = rootDocMatch[1];
      const isEn = Boolean(rootDocMatch[2]);
      if (Object.hasOwn(docsBundle, slug)) {
        return `${formatStaticPath(basePrefix, `docs/${slug}${isEn ? '.en' : ''}.md`)}${suffix}`;
      }
      if (slug === 'integration' && !isEn && emitIntegrationAlias) {
        return `${formatStaticPath(basePrefix, 'docs/integration.md')}${suffix}`;
      }
      if (builtinDocLookup) {
        const slugFile = `${slug}${isEn ? '.en' : ''}.md`;
        const builtinTarget =
          builtinDocLookup.bySlugFile.get(slugFile) ??
          builtinDocLookup.byRepoPath.get(`docs/${slugFile}`);
        if (builtinTarget) {
          return `${PUBLIC_REPO_BLOB_BASE}${builtinTarget.repoPath}${suffix}`;
        }
      }
    }
    if (hasBasePrefix) {
      return trimmed;
    }
    if (
      pathPart.startsWith('/docs/') ||
      pathPart.startsWith('/images/') ||
      pathPart === '/llms.txt'
    ) {
      return `${formatStaticPath(basePrefix, pathPart.slice(1))}${suffix}`;
    }
    return rawUrl;
  }

  if (sourceRepoPath) {
    const resolved = posix
      .normalize(posix.join(posix.dirname(sourceRepoPath), pathPart))
      .replace(/^\.\//, '');

    if (resolved.startsWith('docs/images/')) {
      const imageRel = resolved.slice('docs/images/'.length);
      if (imageRel && !imageRel.startsWith('../') && !imageRel.includes('/../')) {
        return `${formatStaticPath(basePrefix, `images/${imageRel}`)}${suffix}`;
      }
    }

    const published = publishedByRepoPath.get(resolved);
    if (published) {
      const targetRel =
        published.zh && published.en
          ? lang === 'en'
            ? published.en
            : published.zh
          : (published.zh ?? published.en);
      if (targetRel) {
        return `${formatStaticPath(basePrefix, targetRel)}${suffix}`;
      }
    }

    if (resolved && resolved !== '.' && resolved !== '..' && !resolved.startsWith('../')) {
      return `${PUBLIC_REPO_BLOB_BASE}${resolved}${suffix}`;
    }
    return rawUrl;
  }

  // Overlay or synthetic doc without a repository source path: normalize image & doc links.
  const imgMatch = OVERLAY_IMAGE_REL_PATTERN.exec(pathPart);
  if (imgMatch && imgMatch[1] && !imgMatch[1].includes('..')) {
    return `${formatStaticPath(basePrefix, `images/${imgMatch[1]}`)}${suffix}`;
  }

  const docMatch = OVERLAY_DOC_REL_PATTERN.exec(pathPart);
  if (docMatch) {
    const slug = docMatch[1];
    const isEn = Boolean(docMatch[2]);
    if (Object.hasOwn(docsBundle, slug)) {
      return `${formatStaticPath(basePrefix, `docs/${slug}${isEn ? '.en' : ''}.md`)}${suffix}`;
    }
    if (slug === 'integration' && !isEn && emitIntegrationAlias) {
      return `${formatStaticPath(basePrefix, 'docs/integration.md')}${suffix}`;
    }
  }

  if (builtinDocLookup) {
    const stripped = posix.normalize(pathPart).replace(/^(?:\.\/|\.\.\/)+/, '');
    const builtinTarget =
      builtinDocLookup.byRepoPath.get(stripped) ??
      builtinDocLookup.byRepoPath.get(`docs/${stripped}`) ??
      builtinDocLookup.bySlugFile.get(stripped);
    if (builtinTarget) {
      if (Object.hasOwn(docsBundle, builtinTarget.slug)) {
        const suffixLang = builtinTarget.lang === 'en' ? '.en' : '';
        return `${formatStaticPath(basePrefix, `docs/${builtinTarget.slug}${suffixLang}.md`)}${suffix}`;
      }
      return `${PUBLIC_REPO_BLOB_BASE}${builtinTarget.repoPath}${suffix}`;
    }
  }

  return rawUrl;
}

function consumeInlineCode(line, start) {
  let ticks = 0;
  while (start + ticks < line.length && line[start + ticks] === '`') ticks++;
  let cursor = start + ticks;
  while (cursor < line.length) {
    if (line[cursor] === '`') {
      let run = 0;
      while (cursor + run < line.length && line[cursor + run] === '`') run++;
      if (run === ticks) return cursor + run;
      cursor += run;
      continue;
    }
    cursor++;
  }
  return start + ticks;
}

function findMatchingBracket(line, openIndex) {
  let depth = 0;
  let i = openIndex;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      i = consumeInlineCode(line, i);
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function parseLinkDestination(line, openParenIndex) {
  let i = openParenIndex + 1;
  while (i < line.length && /\s/.test(line[i])) i++;
  const leadingWs = line.slice(openParenIndex + 1, i);

  let urlStart = i;
  let urlEnd = i;
  let angleWrapped = false;

  if (line[i] === '<') {
    angleWrapped = true;
    urlStart = i + 1;
    i++;
    while (i < line.length && line[i] !== '>' && line[i] !== '\n') {
      if (line[i] === '\\' && i + 1 < line.length) {
        i += 2;
        continue;
      }
      i++;
    }
    if (i >= line.length || line[i] !== '>') return null;
    urlEnd = i;
    i++;
  } else {
    let parenDepth = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === '\\' && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (ch === '(') {
        parenDepth++;
      } else if (ch === ')') {
        if (parenDepth === 0) break;
        parenDepth--;
      } else if (/\s/.test(ch)) {
        break;
      }
      i++;
    }
    urlEnd = i;
  }

  const rawUrl = line.slice(urlStart, urlEnd);
  const tailStart = i;
  let parenDepth = 0;
  let inQuote = '';
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (inQuote) {
      if (ch === inQuote) inQuote = '';
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      if (parenDepth === 0) {
        return {
          leadingWs,
          angleWrapped,
          rawUrl,
          tail: line.slice(tailStart, i),
          closeParenIndex: i,
        };
      }
      parenDepth--;
    }
    i++;
  }
  return null;
}

function rewriteImgTag(tag, ctx) {
  return tag.replace(/(\bsrc\s*=\s*)(["'])([^"']+)\2/i, (_full, prefix, quote, url) => {
    const nextUrl = rewriteStaticMarkdownUrl(url, ctx);
    return `${prefix}${quote}${nextUrl}${quote}`;
  });
}

function rewriteInlineLine(line, ctx) {
  let out = '';
  let i = 0;

  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && i + 1 < line.length) {
      out += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '`') {
      const end = consumeInlineCode(line, i);
      out += line.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '<' && /^<img\b/i.test(line.slice(i))) {
      const closeIdx = line.indexOf('>', i);
      if (closeIdx !== -1) {
        out += rewriteImgTag(line.slice(i, closeIdx + 1), ctx);
        i = closeIdx + 1;
        continue;
      }
    }
    if (ch === '[' || (ch === '!' && line[i + 1] === '[')) {
      const isImage = ch === '!';
      const bracketStart = isImage ? i + 1 : i;
      const bracketEnd = findMatchingBracket(line, bracketStart);
      if (bracketEnd !== -1 && line[bracketEnd + 1] === '(') {
        const dest = parseLinkDestination(line, bracketEnd + 1);
        if (dest) {
          const innerLabel = line.slice(bracketStart + 1, bracketEnd);
          const rewrittenLabel = isImage ? innerLabel : rewriteInlineLine(innerLabel, ctx);
          const rewrittenUrl = rewriteStaticMarkdownUrl(dest.rawUrl, ctx);
          const formattedUrl = dest.angleWrapped ? `<${rewrittenUrl}>` : rewrittenUrl;
          out += `${isImage ? '!' : ''}[${rewrittenLabel}](${dest.leadingWs}${formattedUrl}${dest.tail})`;
          i = dest.closeParenIndex + 1;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Rewrite Markdown links, images, HTML `<img>` tags, and reference definitions
 * outside fenced code blocks and inline code spans.
 */
export function rewriteStaticMarkdownContent(markdown, ctx) {
  const lines = markdown.split('\n');
  let activeFenceChar = '';
  let activeFenceLen = 0;

  const rewritten = lines.map((line) => {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const markerChar = marker[0];
      const rest = fenceMatch[2];
      if (!activeFenceChar) {
        if (markerChar !== '`' || !rest.includes('`')) {
          activeFenceChar = markerChar;
          activeFenceLen = marker.length;
        }
        return line;
      }
      if (markerChar === activeFenceChar && marker.length >= activeFenceLen && !rest.trim()) {
        activeFenceChar = '';
        activeFenceLen = 0;
      }
      return line;
    }

    if (activeFenceChar) return line;

    const refDefMatch = /^( {0,3}\[[^\]]+\]:\s*)(<([^>\n]+)>|(\S+))(.*)$/.exec(line);
    if (refDefMatch) {
      const prefix = refDefMatch[1];
      const angleUrl = refDefMatch[3];
      const plainUrl = refDefMatch[4];
      const tail = refDefMatch[5];
      const rawUrl = angleUrl ?? plainUrl ?? '';
      const nextUrl = rewriteStaticMarkdownUrl(rawUrl, ctx);
      const formatted = angleUrl !== undefined ? `<${nextUrl}>` : nextUrl;
      return `${prefix}${formatted}${tail}`;
    }

    return rewriteInlineLine(line, ctx);
  });

  return rewritten.join('\n');
}

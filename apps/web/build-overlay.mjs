import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const BUILTIN_DOC_SOURCES = {
  'quick-start': { zh: 'examples/README.zh-CN.md', en: 'examples/README.md' },
  workspace: { zh: 'docs/workspace.md', en: 'docs/workspace.en.md' },
  plugins: { zh: 'docs/plugins.md', en: 'docs/plugins.en.md' },
  matters: { zh: 'docs/matters.md', en: 'docs/matters.en.md' },
  'multi-device': { zh: 'docs/multi-device.md', en: 'docs/multi-device.en.md' },
  'zero-server-tailscale': {
    zh: 'docs/zero-server-tailscale.md',
    en: 'docs/zero-server-tailscale.en.md',
  },
  api: { zh: 'docs/api.md', en: 'docs/api.en.md' },
  architecture: { zh: 'docs/integration.md', en: 'docs/architecture.md' },
  'runtime-extensions': {
    zh: 'docs/runtime-extensions.md',
    en: 'docs/runtime-extensions.en.md',
  },
  extensions: { zh: 'docs/extensions.md', en: 'docs/extensions.en.md' },
  'hub-platform': { zh: 'packages/hub/README.md', en: 'packages/hub/README.md' },
  development: { zh: 'docs/development.md', en: 'docs/development.en.md' },
};

const BUILTIN_GROUP_IDS = new Set(['start', 'multidevice', 'customize', 'platform']);
const BUILTIN_QUICK_START_TAB_IDS = new Set(['agent', 'single', 'multidevice', 'platform']);
const SIMULATOR_SCENARIO_IDS = new Set([
  'general_matter',
  'mobile_parallel_dev',
  'ai_native_observe',
]);
const SIMULATOR_NODE_STATUSES = new Set([
  'idle',
  'running',
  'needs_decision',
  'done',
  'blocked_guard',
]);
const SIMULATOR_CTA_KINDS = new Set([
  'approve_decision',
  'preview_artifact',
  'open_mention',
  'trigger_handover',
  'next',
]);
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseLocalizedText(value, field, { allowEmpty = false, preserveWhitespace = false } = {}) {
  if (typeof value === 'string') {
    const text = preserveWhitespace ? value : value.trim();
    if (!allowEmpty && !text.trim()) {
      throw new Error(`Overlay field "${field}" must be a non-empty string.`);
    }
    return { zh: text, en: text };
  }
  if (!isPlainObject(value)) {
    throw new Error(`Overlay field "${field}" must be a string or { zh, en } object.`);
  }
  if (value.zh !== undefined && typeof value.zh !== 'string') {
    throw new Error(`Overlay field "${field}.zh" must be a string.`);
  }
  if (value.en !== undefined && typeof value.en !== 'string') {
    throw new Error(`Overlay field "${field}.en" must be a string.`);
  }
  const rawZh =
    typeof value.zh === 'string' ? (preserveWhitespace ? value.zh : value.zh.trim()) : undefined;
  const rawEn =
    typeof value.en === 'string' ? (preserveWhitespace ? value.en : value.en.trim()) : undefined;
  const zh = rawZh !== undefined && rawZh.trim() ? rawZh : rawEn;
  const en = rawEn !== undefined && rawEn.trim() ? rawEn : rawZh;
  if (!allowEmpty && (!zh?.trim() || !en?.trim())) {
    throw new Error(`Overlay field "${field}" must provide non-empty zh/en text.`);
  }
  return { zh: zh ?? '', en: en ?? '' };
}

function validateHttpUrl(raw, field) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`Overlay field "${field}" must be a non-empty http(s) URL.`);
  }
  const trimmed = raw.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Overlay field "${field}" is not a valid URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Overlay field "${field}" must use http:// or https://.`);
  }
  return trimmed;
}

function parseOptionalLocalizedUrl(value, field) {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const url = validateHttpUrl(value, field);
    return { zh: url, en: url };
  }
  if (!isPlainObject(value)) {
    throw new Error(`Overlay field "${field}" must be a URL string or { zh, en } object.`);
  }
  const zh = value.zh !== undefined ? validateHttpUrl(value.zh, `${field}.zh`) : undefined;
  const en = value.en !== undefined ? validateHttpUrl(value.en, `${field}.en`) : undefined;
  if (!zh && !en) {
    throw new Error(`Overlay field "${field}" must specify at least one of zh or en.`);
  }
  return { zh: zh ?? en, en: en ?? zh };
}

function parsePosition(value, field) {
  if (value === undefined) return 'start';
  if (value !== 'start' && value !== 'end') {
    throw new Error(`Overlay field "${field}" must be "start" or "end".`);
  }
  return value;
}

function isInsideRoot(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

async function readOverlayMarkdownFile(overlayDir, relPath, field) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error(`Overlay field "${field}" must be a non-empty file path.`);
  }
  const trimmed = relPath.trim();
  if (isAbsolute(trimmed)) {
    throw new Error(`Overlay markdown path for "${field}" must be relative: ${relPath}`);
  }
  const overlayBoundary = await realpath(dirname(overlayDir));
  const resolvedPath = resolve(overlayDir, trimmed);
  if (!isInsideRoot(overlayBoundary, resolvedPath)) {
    throw new Error(`Overlay markdown path for "${field}" escapes overlay root: ${relPath}`);
  }
  let fileStat;
  try {
    fileStat = await stat(resolvedPath);
  } catch {
    throw new Error(`Overlay markdown file for "${field}" does not exist: ${relPath}`);
  }
  if (!fileStat.isFile()) {
    throw new Error(`Overlay markdown path for "${field}" is not a file: ${relPath}`);
  }
  const realTarget = await realpath(resolvedPath);
  if (!isInsideRoot(overlayBoundary, realTarget)) {
    throw new Error(`Overlay markdown realpath for "${field}" escapes overlay root: ${relPath}`);
  }
  return readFile(realTarget, 'utf8');
}

function parseSimulatorStepOverride(step, prefix) {
  if (!isPlainObject(step)) {
    throw new Error(`Overlay field "${prefix}" must be an object.`);
  }
  if (typeof step.id !== 'string' || !step.id.trim()) {
    throw new Error(`Overlay field "${prefix}.id" must be a non-empty string.`);
  }
  const out = { id: step.id.trim() };
  if (step.label !== undefined) out.label = parseLocalizedText(step.label, `${prefix}.label`);
  if (step.headline !== undefined) {
    out.headline = parseLocalizedText(step.headline, `${prefix}.headline`);
  }
  if (step.detail !== undefined) out.detail = parseLocalizedText(step.detail, `${prefix}.detail`);
  if (step.activeNodes !== undefined) {
    if (!Array.isArray(step.activeNodes)) {
      throw new Error(`Overlay field "${prefix}.activeNodes" must be an array.`);
    }
    out.activeNodes = step.activeNodes.map((node, nodeIdx) => {
      const nodePrefix = `${prefix}.activeNodes[${nodeIdx}]`;
      if (!isPlainObject(node)) {
        throw new Error(`Overlay field "${nodePrefix}" must be an object.`);
      }
      if (typeof node.id !== 'string' || !node.id.trim()) {
        throw new Error(`Overlay field "${nodePrefix}.id" must be a non-empty string.`);
      }
      if (typeof node.status !== 'string' || !SIMULATOR_NODE_STATUSES.has(node.status)) {
        throw new Error(`Overlay field "${nodePrefix}.status" has invalid status.`);
      }
      return {
        id: node.id.trim(),
        title: parseLocalizedText(node.title, `${nodePrefix}.title`),
        badge: parseLocalizedText(node.badge, `${nodePrefix}.badge`),
        status: node.status,
      };
    });
  }
  if (step.cta !== undefined) {
    if (!isPlainObject(step.cta)) {
      throw new Error(`Overlay field "${prefix}.cta" must be an object.`);
    }
    if (typeof step.cta.kind !== 'string' || !SIMULATOR_CTA_KINDS.has(step.cta.kind)) {
      throw new Error(`Overlay field "${prefix}.cta.kind" has invalid kind.`);
    }
    let postActionNodePatch;
    if (step.cta.postActionNodePatch !== undefined) {
      const p = step.cta.postActionNodePatch;
      const pPrefix = `${prefix}.cta.postActionNodePatch`;
      if (!isPlainObject(p) || typeof p.nodeId !== 'string' || !p.nodeId.trim()) {
        throw new Error(`Overlay field "${pPrefix}.nodeId" must be a non-empty string.`);
      }
      if (typeof p.status !== 'string' || !SIMULATOR_NODE_STATUSES.has(p.status)) {
        throw new Error(`Overlay field "${pPrefix}.status" has invalid status.`);
      }
      postActionNodePatch = {
        nodeId: p.nodeId.trim(),
        badge: parseLocalizedText(p.badge, `${pPrefix}.badge`),
        status: p.status,
      };
    }
    out.cta = {
      kind: step.cta.kind,
      label: parseLocalizedText(step.cta.label, `${prefix}.cta.label`),
      feedback: parseLocalizedText(step.cta.feedback, `${prefix}.cta.feedback`),
      ...(postActionNodePatch ? { postActionNodePatch } : {}),
    };
  }
  return out;
}

function parseSimulatorOverrides(rawOverrides) {
  if (rawOverrides === undefined) return undefined;
  if (!isPlainObject(rawOverrides)) {
    throw new Error('Overlay field "simulatorOverrides" must be an object.');
  }
  const overrides = {};
  for (const [scenarioId, rawOverride] of Object.entries(rawOverrides)) {
    if (!SIMULATOR_SCENARIO_IDS.has(scenarioId)) {
      throw new Error(`Overlay simulatorOverrides has unknown scenario id "${scenarioId}".`);
    }
    const prefix = `simulatorOverrides.${scenarioId}`;
    if (!isPlainObject(rawOverride)) {
      throw new Error(`Overlay field "${prefix}" must be an object.`);
    }
    const entry = {};
    if (rawOverride.title !== undefined) {
      entry.title = parseLocalizedText(rawOverride.title, `${prefix}.title`);
    }
    if (rawOverride.subtitle !== undefined) {
      entry.subtitle = parseLocalizedText(rawOverride.subtitle, `${prefix}.subtitle`);
    }
    if (rawOverride.badge !== undefined) {
      entry.badge = parseLocalizedText(rawOverride.badge, `${prefix}.badge`);
    }
    if (rawOverride.assistPrompt !== undefined) {
      entry.assistPrompt = parseLocalizedText(rawOverride.assistPrompt, `${prefix}.assistPrompt`);
    }
    if (rawOverride.observeNote !== undefined) {
      entry.observeNote = parseLocalizedText(rawOverride.observeNote, `${prefix}.observeNote`);
    }
    if (rawOverride.steps !== undefined) {
      if (!Array.isArray(rawOverride.steps)) {
        throw new Error(`Overlay field "${prefix}.steps" must be an array.`);
      }
      entry.steps = rawOverride.steps.map((step, idx) =>
        parseSimulatorStepOverride(step, `${prefix}.steps[${idx}]`),
      );
    }
    overrides[scenarioId] = entry;
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

export async function loadDocsOverlay(overlayInput) {
  const resolvedInput = resolve(overlayInput);
  let inputStat;
  try {
    inputStat = await stat(resolvedInput);
  } catch {
    throw new Error(`Docs overlay path does not exist: ${overlayInput}`);
  }

  let overlayFile;
  let overlayDir;
  if (inputStat.isDirectory()) {
    overlayDir = resolvedInput;
    overlayFile = join(resolvedInput, 'overlay.json');
  } else if (inputStat.isFile()) {
    overlayFile = resolvedInput;
    overlayDir = dirname(resolvedInput);
  } else {
    throw new Error(`Docs overlay path must be a directory or JSON file: ${overlayInput}`);
  }

  let rawText;
  try {
    rawText = await readFile(overlayFile, 'utf8');
  } catch {
    throw new Error(`Docs overlay manifest not found: ${overlayFile}`);
  }

  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid JSON in docs overlay manifest (${basename(overlayFile)}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(raw)) {
    throw new Error('Docs overlay manifest root must be a JSON object.');
  }

  const siteBadge =
    raw.siteBadge !== undefined ? parseLocalizedText(raw.siteBadge, 'siteBadge') : undefined;

  const extraGroups = [];
  const seenGroupIds = new Set();
  if (raw.extraGroups !== undefined) {
    if (!Array.isArray(raw.extraGroups)) {
      throw new Error('Overlay field "extraGroups" must be an array.');
    }
    for (let i = 0; i < raw.extraGroups.length; i++) {
      const group = raw.extraGroups[i];
      const prefix = `extraGroups[${i}]`;
      if (!isPlainObject(group)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      if (typeof group.id !== 'string' || !SLUG_PATTERN.test(group.id)) {
        throw new Error(
          `Overlay field "${prefix}.id" must be a lowercase kebab-case identifier (letters, digits, hyphens).`,
        );
      }
      if (BUILTIN_GROUP_IDS.has(group.id)) {
        throw new Error(`Overlay group id "${group.id}" conflicts with a built-in group.`);
      }
      if (seenGroupIds.has(group.id)) {
        throw new Error(`Duplicate overlay group id "${group.id}".`);
      }
      seenGroupIds.add(group.id);
      extraGroups.push({
        id: group.id,
        label: parseLocalizedText(group.label, `${prefix}.label`),
        position: parsePosition(group.position, `${prefix}.position`),
      });
    }
  }

  const validGroupIds = new Set([...BUILTIN_GROUP_IDS, ...seenGroupIds]);
  const extraDocs = [];
  const extraBundle = {};
  const seenSlugs = new Set();
  if (raw.extraDocs !== undefined) {
    if (!Array.isArray(raw.extraDocs)) {
      throw new Error('Overlay field "extraDocs" must be an array.');
    }
    for (let i = 0; i < raw.extraDocs.length; i++) {
      const doc = raw.extraDocs[i];
      const prefix = `extraDocs[${i}]`;
      if (!isPlainObject(doc)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      if (typeof doc.slug !== 'string' || !SLUG_PATTERN.test(doc.slug)) {
        throw new Error(
          `Overlay field "${prefix}.slug" must be a lowercase kebab-case slug (letters, digits, hyphens).`,
        );
      }
      if (Object.hasOwn(BUILTIN_DOC_SOURCES, doc.slug)) {
        throw new Error(`Overlay doc slug "${doc.slug}" conflicts with a built-in doc slug.`);
      }
      if (seenSlugs.has(doc.slug)) {
        throw new Error(`Duplicate overlay doc slug "${doc.slug}".`);
      }
      seenSlugs.add(doc.slug);

      if (typeof doc.group !== 'string' || !validGroupIds.has(doc.group)) {
        throw new Error(
          `Overlay field "${prefix}.group" ("${String(doc.group ?? '')}") must match a built-in group or an id in extraGroups.`,
        );
      }

      const title = parseLocalizedText(doc.title, `${prefix}.title`);
      const summary =
        doc.summary !== undefined
          ? parseLocalizedText(doc.summary, `${prefix}.summary`, { allowEmpty: true })
          : { zh: '', en: '' };
      const sourceUrl = parseOptionalLocalizedUrl(doc.sourceUrl, `${prefix}.sourceUrl`);

      let zhContent;
      let enContent;
      if (typeof doc.files === 'string') {
        const content = await readOverlayMarkdownFile(overlayDir, doc.files, `${prefix}.files`);
        zhContent = content;
        enContent = content;
      } else if (isPlainObject(doc.files)) {
        const hasZh = doc.files.zh !== undefined;
        const hasEn = doc.files.en !== undefined;
        if (!hasZh && !hasEn) {
          throw new Error(`Overlay field "${prefix}.files" must specify at least one of zh or en.`);
        }
        const readZh = hasZh
          ? await readOverlayMarkdownFile(overlayDir, doc.files.zh, `${prefix}.files.zh`)
          : undefined;
        const readEn = hasEn
          ? await readOverlayMarkdownFile(overlayDir, doc.files.en, `${prefix}.files.en`)
          : undefined;
        zhContent = readZh ?? readEn;
        enContent = readEn ?? readZh;
      } else {
        throw new Error(
          `Overlay field "${prefix}.files" must be a relative file path or { zh, en } object.`,
        );
      }

      extraBundle[doc.slug] = { zh: zhContent, en: enContent };
      extraDocs.push({
        slug: doc.slug,
        group: doc.group,
        title,
        summary,
        ...(sourceUrl ? { sourceUrl } : {}),
      });
    }
  }

  const validDocSlugs = new Set([...Object.keys(BUILTIN_DOC_SOURCES), ...seenSlugs]);
  const extraQuickStartTabs = [];
  const seenTabIds = new Set();
  if (raw.extraQuickStartTabs !== undefined) {
    if (!Array.isArray(raw.extraQuickStartTabs)) {
      throw new Error('Overlay field "extraQuickStartTabs" must be an array.');
    }
    for (let i = 0; i < raw.extraQuickStartTabs.length; i++) {
      const tab = raw.extraQuickStartTabs[i];
      const prefix = `extraQuickStartTabs[${i}]`;
      if (!isPlainObject(tab)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      if (typeof tab.id !== 'string' || !SLUG_PATTERN.test(tab.id)) {
        throw new Error(
          `Overlay field "${prefix}.id" must be a lowercase kebab-case identifier (letters, digits, hyphens).`,
        );
      }
      if (BUILTIN_QUICK_START_TAB_IDS.has(tab.id)) {
        throw new Error(
          `Overlay quick-start tab id "${tab.id}" conflicts with a built-in quick-start tab.`,
        );
      }
      if (seenTabIds.has(tab.id)) {
        throw new Error(`Duplicate overlay quick-start tab id "${tab.id}".`);
      }
      seenTabIds.add(tab.id);

      const label = parseLocalizedText(tab.label, `${prefix}.label`);
      const code = parseLocalizedText(tab.code, `${prefix}.code`, { preserveWhitespace: true });
      const note =
        tab.note !== undefined
          ? parseLocalizedText(tab.note, `${prefix}.note`, { allowEmpty: true })
          : undefined;
      let docSlug;
      if (tab.docSlug !== undefined) {
        if (typeof tab.docSlug !== 'string' || !validDocSlugs.has(tab.docSlug)) {
          throw new Error(
            `Overlay field "${prefix}.docSlug" ("${String(tab.docSlug)}") must reference a built-in or overlay doc slug.`,
          );
        }
        docSlug = tab.docSlug;
      }
      let kind;
      if (tab.kind !== undefined) {
        if (tab.kind !== 'command' && tab.kind !== 'prompt') {
          throw new Error(`Overlay field "${prefix}.kind" must be "command" or "prompt".`);
        }
        kind = tab.kind;
      }
      const position = parsePosition(tab.position, `${prefix}.position`);
      extraQuickStartTabs.push({
        id: tab.id,
        label,
        code,
        ...(note ? { note } : {}),
        ...(kind ? { kind } : {}),
        ...(docSlug ? { docSlug } : {}),
        position,
      });
    }
  }

  let hiddenQuickStartTabIds;
  if (raw.hiddenQuickStartTabIds !== undefined) {
    if (!Array.isArray(raw.hiddenQuickStartTabIds)) {
      throw new Error('Overlay field "hiddenQuickStartTabIds" must be an array of tab ids.');
    }
    const seenHidden = new Set();
    const cleaned = [];
    for (let i = 0; i < raw.hiddenQuickStartTabIds.length; i++) {
      const id = raw.hiddenQuickStartTabIds[i];
      if (typeof id !== 'string' || !SLUG_PATTERN.test(id.trim())) {
        throw new Error(
          `Overlay field "hiddenQuickStartTabIds[${i}]" must be a lowercase kebab-case identifier.`,
        );
      }
      const normalized = id.trim();
      if (!seenHidden.has(normalized)) {
        seenHidden.add(normalized);
        cleaned.push(normalized);
      }
    }
    if (cleaned.length > 0) {
      hiddenQuickStartTabIds = cleaned;
    }
  }

  let replaceQuickStartTabs;
  if (raw.replaceQuickStartTabs !== undefined) {
    if (typeof raw.replaceQuickStartTabs !== 'boolean') {
      throw new Error('Overlay field "replaceQuickStartTabs" must be a boolean.');
    }
    if (raw.replaceQuickStartTabs) {
      replaceQuickStartTabs = true;
    }
  }

  const simulatorOverrides = parseSimulatorOverrides(raw.simulatorOverrides);

  let imagesDir;
  if (raw.extraImagesDir !== undefined) {
    if (typeof raw.extraImagesDir !== 'string' || !raw.extraImagesDir.trim()) {
      throw new Error('Overlay field "extraImagesDir" must be a non-empty directory path.');
    }
    const candidateDir = resolve(overlayDir, raw.extraImagesDir);
    let imgStat;
    try {
      imgStat = await stat(candidateDir);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        imgStat = undefined;
      } else {
        throw err;
      }
    }
    if (imgStat) {
      if (!imgStat.isDirectory()) {
        throw new Error(`Overlay "extraImagesDir" is not a directory: ${raw.extraImagesDir}`);
      }
      imagesDir = candidateDir;
    }
  }

  return {
    manifest: {
      ...(siteBadge ? { siteBadge } : {}),
      extraGroups,
      extraDocs,
      extraQuickStartTabs,
      ...(hiddenQuickStartTabIds ? { hiddenQuickStartTabIds } : {}),
      ...(replaceQuickStartTabs ? { replaceQuickStartTabs } : {}),
      ...(simulatorOverrides ? { simulatorOverrides } : {}),
    },
    extraBundle,
    imagesDir,
  };
}

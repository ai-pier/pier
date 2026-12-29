const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const LOCALIZED_KEYS = new Set(['zh', 'en']);

const LANDING_OVERRIDE_KEYS = new Set([
  'quickStartSubtitle',
  'journeySubtitle',
  'journeyCards',
  'showcaseFeatures',
  'topologyNodes',
  'topologyFlowHops',
]);
const JOURNEY_PATCH_KEYS = new Set(['tag', 'title', 'desc', 'bullets', 'slug']);
const SHOWCASE_PATCH_KEYS = new Set(['tag', 'title', 'desc', 'primaryCta']);
const PRIMARY_CTA_KEYS = new Set(['label', 'slug']);
const TOPOLOGY_NODE_PATCH_KEYS = new Set([
  'subtitle',
  'protocolTags',
  'highlights',
  'docSlug',
  'docLabel',
]);
const TOPOLOGY_HOP_PATCH_KEYS = new Set(['edgeNote']);

export const BUILTIN_JOURNEY_CARD_IDS = new Set([
  'quick-start',
  'matters',
  'plugins',
  'pier-world',
  'multi-device',
  'hub-platform',
]);
export const BUILTIN_SHOWCASE_FEATURE_IDS = new Set([
  'parallel-matters',
  'zero-intrusion-plugins',
  'pier-world-25d',
  'multi-device-context',
]);
export const BUILTIN_TOPOLOGY_NODE_IDS = new Set([
  'clients',
  'hub',
  'wss-tunnel',
  'device-nodes',
  'runtime-broker',
  'native-agents',
]);
export const BUILTIN_TOPOLOGY_HOP_IDS = new Set([
  'hop-1',
  'hop-2',
  'hop-3',
  'hop-4',
  'hop-5',
  'hop-6',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function assertNoReservedKeys(value, field = 'manifest') {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoReservedKeys(value[i], `${field}[${i}]`);
    }
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (RESERVED_KEYS.has(key)) {
      throw new Error(`Overlay field "${field}.${key}" uses a reserved prototype property name.`);
    }
    assertNoReservedKeys(value[key], `${field}.${key}`);
  }
}

function assertAllowedKeys(obj, allowedKeys, field, { allowEmpty = false } = {}) {
  const keys = Object.getOwnPropertyNames(obj);
  for (const key of keys) {
    if (RESERVED_KEYS.has(key)) {
      throw new Error(`Overlay field "${field}.${key}" uses a reserved prototype property name.`);
    }
    if (!allowedKeys.has(key)) {
      throw new Error(`Overlay field "${field}.${key}" is not a supported key.`);
    }
  }
  if (!allowEmpty && keys.length === 0) {
    throw new Error(`Overlay field "${field}" must not be an empty object.`);
  }
}

function parseStrictLocalizedText(value, field, parseLocalizedText) {
  if (isPlainObject(value)) {
    assertAllowedKeys(value, LOCALIZED_KEYS, field);
  }
  return parseLocalizedText(value, field);
}

function parseNonEmptyStringArray(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`Overlay field "${field}" must be a non-empty array of strings.`);
  }
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== 'string' || !item.trim()) {
      throw new Error(`Overlay field "${field}[${i}]" must be a non-empty string.`);
    }
    out.push(item.trim());
  }
  return out;
}

function parseLocalizedStringArray(value, field) {
  if (Array.isArray(value)) {
    const items = parseNonEmptyStringArray(value, field);
    return { zh: items, en: items };
  }
  if (!isPlainObject(value)) {
    throw new Error(`Overlay field "${field}" must be a string[] or { zh, en } object.`);
  }
  assertAllowedKeys(value, LOCALIZED_KEYS, field);
  const zh = value.zh !== undefined ? parseNonEmptyStringArray(value.zh, `${field}.zh`) : undefined;
  const en = value.en !== undefined ? parseNonEmptyStringArray(value.en, `${field}.en`) : undefined;
  if (!zh && !en) {
    throw new Error(`Overlay field "${field}" must provide non-empty zh/en string arrays.`);
  }
  return { zh: zh ?? en, en: en ?? zh };
}

function assertValidDocSlug(value, field, validDocSlugs) {
  if (typeof value !== 'string' || !SLUG_PATTERN.test(value.trim())) {
    throw new Error(`Overlay field "${field}" must be a valid lowercase kebab-case doc slug.`);
  }
  const normalized = value.trim();
  if (!validDocSlugs.has(normalized)) {
    throw new Error(
      `Overlay field "${field}" ("${normalized}") must reference a visible built-in or overlay doc slug.`,
    );
  }
  return normalized;
}

export function parseHiddenDocSlugs(raw, builtinDocSlugs, extraDocSlugs) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error('Overlay field "hiddenDocSlugs" must be an array of doc slugs.');
  }
  const seen = new Set();
  const cleaned = [];
  for (let i = 0; i < raw.length; i++) {
    const slug = raw[i];
    if (typeof slug !== 'string' || !SLUG_PATTERN.test(slug.trim())) {
      throw new Error(
        `Overlay field "hiddenDocSlugs[${i}]" must be a lowercase kebab-case slug (letters, digits, hyphens).`,
      );
    }
    const normalized = slug.trim();
    if (seen.has(normalized)) {
      throw new Error(
        `Duplicate doc slug "${normalized}" in overlay field "hiddenDocSlugs[${i}]".`,
      );
    }
    if (extraDocSlugs.has(normalized)) {
      throw new Error(
        `Overlay field "hiddenDocSlugs[${i}]" ("${normalized}") conflicts with an extraDocs slug.`,
      );
    }
    if (!builtinDocSlugs.has(normalized)) {
      throw new Error(
        `Overlay field "hiddenDocSlugs[${i}]" ("${normalized}") is not a known built-in doc slug.`,
      );
    }
    seen.add(normalized);
    cleaned.push(normalized);
  }
  const visibleCount = builtinDocSlugs.size - seen.size + extraDocSlugs.size;
  if (visibleCount <= 0) {
    throw new Error(
      'Overlay field "hiddenDocSlugs" cannot hide every document; at least one visible doc is required.',
    );
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function parsePatchMap(rawMap, allowedIds, field, parsePatch) {
  if (rawMap === undefined) return undefined;
  if (!isPlainObject(rawMap)) {
    throw new Error(`Overlay field "${field}" must be an object.`);
  }
  assertAllowedKeys(rawMap, allowedIds, field);
  const out = {};
  for (const key of Object.getOwnPropertyNames(rawMap)) {
    out[key] = parsePatch(rawMap[key], `${field}.${key}`);
  }
  return out;
}

export function parseLandingOverrides(raw, validDocSlugs, parseLocalizedText) {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error('Overlay field "landingOverrides" must be an object.');
  }
  assertNoReservedKeys(raw, 'landingOverrides');
  assertAllowedKeys(raw, LANDING_OVERRIDE_KEYS, 'landingOverrides');

  const out = {};
  if (raw.quickStartSubtitle !== undefined) {
    out.quickStartSubtitle = parseStrictLocalizedText(
      raw.quickStartSubtitle,
      'landingOverrides.quickStartSubtitle',
      parseLocalizedText,
    );
  }
  if (raw.journeySubtitle !== undefined) {
    out.journeySubtitle = parseStrictLocalizedText(
      raw.journeySubtitle,
      'landingOverrides.journeySubtitle',
      parseLocalizedText,
    );
  }

  const journeyCards = parsePatchMap(
    raw.journeyCards,
    BUILTIN_JOURNEY_CARD_IDS,
    'landingOverrides.journeyCards',
    (rawPatch, prefix) => {
      if (!isPlainObject(rawPatch)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      assertAllowedKeys(rawPatch, JOURNEY_PATCH_KEYS, prefix);
      const patch = {};
      if (rawPatch.tag !== undefined) {
        patch.tag = parseStrictLocalizedText(rawPatch.tag, `${prefix}.tag`, parseLocalizedText);
      }
      if (rawPatch.title !== undefined) {
        patch.title = parseStrictLocalizedText(
          rawPatch.title,
          `${prefix}.title`,
          parseLocalizedText,
        );
      }
      if (rawPatch.desc !== undefined) {
        patch.desc = parseStrictLocalizedText(rawPatch.desc, `${prefix}.desc`, parseLocalizedText);
      }
      if (rawPatch.bullets !== undefined) {
        patch.bullets = parseLocalizedStringArray(rawPatch.bullets, `${prefix}.bullets`);
      }
      if (rawPatch.slug !== undefined) {
        patch.slug = assertValidDocSlug(rawPatch.slug, `${prefix}.slug`, validDocSlugs);
      }
      return patch;
    },
  );
  if (journeyCards) out.journeyCards = journeyCards;

  const showcaseFeatures = parsePatchMap(
    raw.showcaseFeatures,
    BUILTIN_SHOWCASE_FEATURE_IDS,
    'landingOverrides.showcaseFeatures',
    (rawPatch, prefix) => {
      if (!isPlainObject(rawPatch)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      assertAllowedKeys(rawPatch, SHOWCASE_PATCH_KEYS, prefix);
      const patch = {};
      if (rawPatch.tag !== undefined) {
        patch.tag = parseStrictLocalizedText(rawPatch.tag, `${prefix}.tag`, parseLocalizedText);
      }
      if (rawPatch.title !== undefined) {
        patch.title = parseStrictLocalizedText(
          rawPatch.title,
          `${prefix}.title`,
          parseLocalizedText,
        );
      }
      if (rawPatch.desc !== undefined) {
        patch.desc = parseStrictLocalizedText(rawPatch.desc, `${prefix}.desc`, parseLocalizedText);
      }
      if (rawPatch.primaryCta !== undefined) {
        if (!isPlainObject(rawPatch.primaryCta)) {
          throw new Error(`Overlay field "${prefix}.primaryCta" must be an object.`);
        }
        assertAllowedKeys(rawPatch.primaryCta, PRIMARY_CTA_KEYS, `${prefix}.primaryCta`);
        patch.primaryCta = {
          label: parseStrictLocalizedText(
            rawPatch.primaryCta.label,
            `${prefix}.primaryCta.label`,
            parseLocalizedText,
          ),
          slug: assertValidDocSlug(
            rawPatch.primaryCta.slug,
            `${prefix}.primaryCta.slug`,
            validDocSlugs,
          ),
        };
      }
      return patch;
    },
  );
  if (showcaseFeatures) out.showcaseFeatures = showcaseFeatures;

  const topologyNodes = parsePatchMap(
    raw.topologyNodes,
    BUILTIN_TOPOLOGY_NODE_IDS,
    'landingOverrides.topologyNodes',
    (rawPatch, prefix) => {
      if (!isPlainObject(rawPatch)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      assertAllowedKeys(rawPatch, TOPOLOGY_NODE_PATCH_KEYS, prefix);
      const patch = {};
      if (rawPatch.subtitle !== undefined) {
        patch.subtitle = parseStrictLocalizedText(
          rawPatch.subtitle,
          `${prefix}.subtitle`,
          parseLocalizedText,
        );
      }
      if (rawPatch.protocolTags !== undefined) {
        patch.protocolTags = parseNonEmptyStringArray(
          rawPatch.protocolTags,
          `${prefix}.protocolTags`,
        );
      }
      if (rawPatch.highlights !== undefined) {
        patch.highlights = parseLocalizedStringArray(rawPatch.highlights, `${prefix}.highlights`);
      }
      if (rawPatch.docSlug !== undefined) {
        patch.docSlug = assertValidDocSlug(rawPatch.docSlug, `${prefix}.docSlug`, validDocSlugs);
      }
      if (rawPatch.docLabel !== undefined) {
        patch.docLabel = parseStrictLocalizedText(
          rawPatch.docLabel,
          `${prefix}.docLabel`,
          parseLocalizedText,
        );
      }
      return patch;
    },
  );
  if (topologyNodes) out.topologyNodes = topologyNodes;

  const topologyFlowHops = parsePatchMap(
    raw.topologyFlowHops,
    BUILTIN_TOPOLOGY_HOP_IDS,
    'landingOverrides.topologyFlowHops',
    (rawPatch, prefix) => {
      if (!isPlainObject(rawPatch)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      assertAllowedKeys(rawPatch, TOPOLOGY_HOP_PATCH_KEYS, prefix);
      const patch = {};
      if (rawPatch.edgeNote !== undefined) {
        patch.edgeNote = parseStrictLocalizedText(
          rawPatch.edgeNote,
          `${prefix}.edgeNote`,
          parseLocalizedText,
        );
      }
      return patch;
    },
  );
  if (topologyFlowHops) out.topologyFlowHops = topologyFlowHops;

  return out;
}

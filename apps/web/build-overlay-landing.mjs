const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PATCH_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

export function parseHiddenDocSlugs(raw, extraDocSlugs) {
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
    if (extraDocSlugs.has(normalized)) {
      throw new Error(
        `Overlay field "hiddenDocSlugs[${i}]" ("${normalized}") conflicts with an extraDocs slug.`,
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      cleaned.push(normalized);
    }
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function parsePatchMap(rawMap, field, parsePatch) {
  if (rawMap === undefined) return undefined;
  if (!isPlainObject(rawMap)) {
    throw new Error(`Overlay field "${field}" must be an object.`);
  }
  const out = {};
  for (const [key, rawPatch] of Object.entries(rawMap)) {
    if (!PATCH_KEY_PATTERN.test(key)) {
      throw new Error(`Overlay field "${field}.${key}" has an invalid patch key.`);
    }
    const patch = parsePatch(rawPatch, `${field}.${key}`);
    if (Object.keys(patch).length > 0) {
      out[key] = patch;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseLandingOverrides(raw, validDocSlugs, parseLocalizedText) {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error('Overlay field "landingOverrides" must be an object.');
  }

  const out = {};
  if (raw.quickStartSubtitle !== undefined) {
    out.quickStartSubtitle = parseLocalizedText(
      raw.quickStartSubtitle,
      'landingOverrides.quickStartSubtitle',
    );
  }
  if (raw.journeySubtitle !== undefined) {
    out.journeySubtitle = parseLocalizedText(
      raw.journeySubtitle,
      'landingOverrides.journeySubtitle',
    );
  }

  const journeyCards = parsePatchMap(
    raw.journeyCards,
    'landingOverrides.journeyCards',
    (rawPatch, prefix) => {
      if (!isPlainObject(rawPatch)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      const patch = {};
      if (rawPatch.tag !== undefined) {
        patch.tag = parseLocalizedText(rawPatch.tag, `${prefix}.tag`);
      }
      if (rawPatch.title !== undefined) {
        patch.title = parseLocalizedText(rawPatch.title, `${prefix}.title`);
      }
      if (rawPatch.desc !== undefined) {
        patch.desc = parseLocalizedText(rawPatch.desc, `${prefix}.desc`);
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
    'landingOverrides.showcaseFeatures',
    (rawPatch, prefix) => {
      if (!isPlainObject(rawPatch)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      const patch = {};
      if (rawPatch.tag !== undefined) {
        patch.tag = parseLocalizedText(rawPatch.tag, `${prefix}.tag`);
      }
      if (rawPatch.title !== undefined) {
        patch.title = parseLocalizedText(rawPatch.title, `${prefix}.title`);
      }
      if (rawPatch.desc !== undefined) {
        patch.desc = parseLocalizedText(rawPatch.desc, `${prefix}.desc`);
      }
      if (rawPatch.primaryCta !== undefined) {
        if (!isPlainObject(rawPatch.primaryCta)) {
          throw new Error(`Overlay field "${prefix}.primaryCta" must be an object.`);
        }
        patch.primaryCta = {
          label: parseLocalizedText(rawPatch.primaryCta.label, `${prefix}.primaryCta.label`),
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
    'landingOverrides.topologyNodes',
    (rawPatch, prefix) => {
      if (!isPlainObject(rawPatch)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      const patch = {};
      if (rawPatch.subtitle !== undefined) {
        patch.subtitle = parseLocalizedText(rawPatch.subtitle, `${prefix}.subtitle`);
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
        patch.docLabel = parseLocalizedText(rawPatch.docLabel, `${prefix}.docLabel`);
      }
      return patch;
    },
  );
  if (topologyNodes) out.topologyNodes = topologyNodes;

  const topologyFlowHops = parsePatchMap(
    raw.topologyFlowHops,
    'landingOverrides.topologyFlowHops',
    (rawPatch, prefix) => {
      if (!isPlainObject(rawPatch)) {
        throw new Error(`Overlay field "${prefix}" must be an object.`);
      }
      const patch = {};
      if (rawPatch.edgeNote !== undefined) {
        patch.edgeNote = parseLocalizedText(rawPatch.edgeNote, `${prefix}.edgeNote`);
      }
      return patch;
    },
  );
  if (topologyFlowHops) out.topologyFlowHops = topologyFlowHops;

  return Object.keys(out).length > 0 ? out : undefined;
}

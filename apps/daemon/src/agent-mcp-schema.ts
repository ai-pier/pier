import type { Tool } from '@modelcontextprotocol/sdk/types.js';

const MAX_SCHEMA_DEPTH = 64;

const SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
]);

const SCHEMA_SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'additionalProperties',
  'additionalItems',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'propertyNames',
]);

const SCHEMA_ARRAY_SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  'anyOf',
  'oneOf',
  'allOf',
  'prefixItems',
]);

const TYPE_SPECIFIC_KEYWORDS: Readonly<Record<string, ReadonlySet<string>>> = {
  string: new Set([
    'minLength',
    'maxLength',
    'pattern',
    'format',
    'contentEncoding',
    'contentMediaType',
  ]),
  number: new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']),
  integer: new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']),
  array: new Set([
    'items',
    'prefixItems',
    'additionalItems',
    'minItems',
    'maxItems',
    'uniqueItems',
    'contains',
  ]),
  object: new Set([
    'properties',
    'required',
    'additionalProperties',
    'patternProperties',
    'minProperties',
    'maxProperties',
    'dependentRequired',
    'dependentSchemas',
    'propertyNames',
  ]),
};

const ALL_TYPE_SPECIFIC_KEYWORDS: ReadonlySet<string> = new Set(
  Object.values(TYPE_SPECIFIC_KEYWORDS).flatMap((set) => [...set]),
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTrivialStringPropertyNames(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === 'type' && value.type === 'string';
}

function matchesJsonType(value: unknown, jsonType: string): boolean {
  switch (jsonType) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainRecord(value);
    default:
      return false;
  }
}

function clonePlainValue(value: unknown, depth: number, ancestors: WeakSet<object>): unknown {
  if (depth > MAX_SCHEMA_DEPTH) return undefined;
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return [];
    ancestors.add(value);
    try {
      return value.map((item) => clonePlainValue(item, depth + 1, ancestors));
    } finally {
      ancestors.delete(value);
    }
  }
  if (!isPlainRecord(value)) return value;
  if (ancestors.has(value)) return {};
  ancestors.add(value);
  try {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) continue;
      out[key] = clonePlainValue(entry, depth + 1, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

function expandUnionTypes(
  normalized: Record<string, unknown>,
  types: readonly string[],
): Record<string, unknown> {
  const outer: Record<string, unknown> = {};
  const typeFields: Record<string, unknown> = {};
  let enumValues: unknown[] | undefined;
  let hasConst = false;
  let constValue: unknown;
  let existingAnyOf: unknown[] | undefined;

  for (const [key, value] of Object.entries(normalized)) {
    if (key === 'type') continue;
    if (key === 'enum' && Array.isArray(value)) {
      enumValues = value;
      continue;
    }
    if (key === 'const') {
      hasConst = true;
      constValue = value;
      continue;
    }
    if (key === 'anyOf' && Array.isArray(value)) {
      existingAnyOf = value;
      continue;
    }
    if (ALL_TYPE_SPECIFIC_KEYWORDS.has(key)) {
      typeFields[key] = value;
    } else {
      outer[key] = value;
    }
  }

  const branches: Record<string, unknown>[] = [];
  for (const jsonType of types) {
    if (hasConst && !matchesJsonType(constValue, jsonType)) {
      continue;
    }
    let matchedEnum: unknown[] | undefined;
    if (enumValues !== undefined) {
      matchedEnum = enumValues.filter((item) => matchesJsonType(item, jsonType));
      if (matchedEnum.length === 0) {
        continue;
      }
    }
    const branch: Record<string, unknown> = { type: jsonType };
    const allowedKeys = TYPE_SPECIFIC_KEYWORDS[jsonType];
    if (allowedKeys) {
      for (const [fieldKey, fieldValue] of Object.entries(typeFields)) {
        if (allowedKeys.has(fieldKey)) {
          branch[fieldKey] = fieldValue;
        }
      }
    }
    if (matchedEnum !== undefined && jsonType !== 'null') {
      branch.enum = matchedEnum;
    }
    if (hasConst) {
      branch.const = constValue;
    }
    branches.push(branch);
  }

  if (branches.length === 0) {
    return { ...outer, not: {} };
  }

  if (branches.length === 1) {
    const merged: Record<string, unknown> = { ...outer, ...branches[0] };
    if (existingAnyOf) {
      merged.anyOf = existingAnyOf;
    }
    return merged;
  }

  if (existingAnyOf) {
    const existingAllOf = Array.isArray(outer.allOf) ? outer.allOf : [];
    outer.allOf = [...existingAllOf, { anyOf: branches }, { anyOf: existingAnyOf }];
  } else {
    outer.anyOf = branches;
  }
  return outer;
}

function normalizeSchemaNode(
  node: Record<string, unknown>,
  depth: number,
  ancestors: WeakSet<object>,
): Record<string, unknown> {
  if (depth > MAX_SCHEMA_DEPTH || ancestors.has(node)) return {};
  ancestors.add(node);
  try {
    const normalized: Record<string, unknown> = {};
    for (const [key, rawValue] of Object.entries(node)) {
      if (key === '$schema' || rawValue === undefined) continue;

      if (SCHEMA_MAP_KEYWORDS.has(key) && isPlainRecord(rawValue)) {
        const mapped: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(rawValue)) {
          if (propSchema === undefined) continue;
          mapped[propName] = isPlainRecord(propSchema)
            ? normalizeSchemaNode(propSchema, depth + 1, ancestors)
            : clonePlainValue(propSchema, depth + 1, ancestors);
        }
        normalized[key] = mapped;
        continue;
      }

      if (key === 'items') {
        if (isPlainRecord(rawValue)) {
          normalized[key] = normalizeSchemaNode(rawValue, depth + 1, ancestors);
        } else if (Array.isArray(rawValue)) {
          normalized[key] = rawValue.map((item) =>
            isPlainRecord(item)
              ? normalizeSchemaNode(item, depth + 1, ancestors)
              : clonePlainValue(item, depth + 1, ancestors),
          );
        } else {
          normalized[key] = rawValue;
        }
        continue;
      }

      if (SCHEMA_ARRAY_SUBSCHEMA_KEYWORDS.has(key) && Array.isArray(rawValue)) {
        normalized[key] = rawValue.map((item) =>
          isPlainRecord(item)
            ? normalizeSchemaNode(item, depth + 1, ancestors)
            : clonePlainValue(item, depth + 1, ancestors),
        );
        continue;
      }

      if (SCHEMA_SUBSCHEMA_KEYWORDS.has(key) && isPlainRecord(rawValue)) {
        const sub = normalizeSchemaNode(rawValue, depth + 1, ancestors);
        if (key === 'propertyNames' && isTrivialStringPropertyNames(sub)) {
          continue;
        }
        normalized[key] = sub;
        continue;
      }

      normalized[key] = clonePlainValue(rawValue, depth + 1, ancestors);
    }

    if (Array.isArray(normalized.type)) {
      const types = [
        ...new Set(
          normalized.type.filter((item): item is string => typeof item === 'string' && item !== ''),
        ),
      ];
      if (types.length === 1) {
        normalized.type = types[0];
      } else if (types.length > 1) {
        return expandUnionTypes(normalized, types);
      }
    }

    return normalized;
  } finally {
    ancestors.delete(node);
  }
}

const COMPACT_DROP_KEYWORDS: ReadonlySet<string> = new Set([
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
]);

function isEmptyPlainRecord(value: unknown): boolean {
  return isPlainRecord(value) && Object.keys(value).length === 0;
}

function compactSchemaNode(
  node: Record<string, unknown>,
  depth: number,
  ancestors: WeakSet<object>,
): Record<string, unknown> {
  if (depth > MAX_SCHEMA_DEPTH || ancestors.has(node)) return {};
  ancestors.add(node);
  try {
    const compacted: Record<string, unknown> = {};
    for (const [key, rawValue] of Object.entries(node)) {
      if (rawValue === undefined || COMPACT_DROP_KEYWORDS.has(key)) continue;
      if (key === 'description' && depth >= 2) continue;
      if (key === 'additionalProperties' && (rawValue === false || isEmptyPlainRecord(rawValue))) {
        continue;
      }

      if (SCHEMA_MAP_KEYWORDS.has(key) && isPlainRecord(rawValue)) {
        const mapped: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(rawValue)) {
          if (propSchema === undefined) continue;
          mapped[propName] = isPlainRecord(propSchema)
            ? compactSchemaNode(propSchema, depth + 1, ancestors)
            : clonePlainValue(propSchema, depth + 1, ancestors);
        }
        compacted[key] = mapped;
        continue;
      }

      if (key === 'items') {
        if (isPlainRecord(rawValue)) {
          compacted[key] = compactSchemaNode(rawValue, depth + 1, ancestors);
        } else if (Array.isArray(rawValue)) {
          compacted[key] = rawValue.map((item) =>
            isPlainRecord(item)
              ? compactSchemaNode(item, depth + 1, ancestors)
              : clonePlainValue(item, depth + 1, ancestors),
          );
        } else {
          compacted[key] = rawValue;
        }
        continue;
      }

      if (SCHEMA_ARRAY_SUBSCHEMA_KEYWORDS.has(key) && Array.isArray(rawValue)) {
        compacted[key] = rawValue.map((item) =>
          isPlainRecord(item)
            ? compactSchemaNode(item, depth + 1, ancestors)
            : clonePlainValue(item, depth + 1, ancestors),
        );
        continue;
      }

      if (SCHEMA_SUBSCHEMA_KEYWORDS.has(key) && isPlainRecord(rawValue)) {
        compacted[key] = compactSchemaNode(rawValue, depth + 1, ancestors);
        continue;
      }

      compacted[key] = clonePlainValue(rawValue, depth + 1, ancestors);
    }
    return compacted;
  } finally {
    ancestors.delete(node);
  }
}

/**
 * Pure, immutable JSON Schema sanitizer for MCP `inputSchema`.
 * Strips `$schema`, converts union `type: [...]` arrays into `anyOf`,
 * and removes redundant Zod v4 `propertyNames: { type: "string" }`.
 */
export function normalizeMcpInputSchema(schema: Record<string, unknown>): Tool['inputSchema'] {
  return normalizeSchemaNode(schema, 0, new WeakSet<object>()) as Tool['inputSchema'];
}

/**
 * Compact wire JSON Schema projection for MCP `compact` eager tools.
 * Preserves every property name, type, enum, const, required, default, format,
 * structure, and description while omitting wire-only constraint facets
 * (min/max lengths, regex patterns, numeric bounds, additionalProperties: false)
 * that remain strictly enforced server-side by Zod and Ajv.
 */
export function compactMcpInputSchema(schema: Record<string, unknown>): Tool['inputSchema'] {
  const normalized = normalizeSchemaNode(schema, 0, new WeakSet<object>());
  return compactSchemaNode(normalized, 0, new WeakSet<object>()) as Tool['inputSchema'];
}

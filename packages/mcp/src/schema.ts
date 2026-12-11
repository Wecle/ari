import { z } from 'zod';

type JsonSchemaObject = Record<string, unknown>;

function resolveLocalRef(ref: string, root: JsonSchemaObject): JsonSchemaObject | undefined {
  if (!ref.startsWith('#/')) return undefined;
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cursor: unknown = root;
  for (const part of parts) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return typeof cursor === 'object' && cursor !== null && !Array.isArray(cursor)
    ? (cursor as JsonSchemaObject)
    : undefined;
}

function isNullSchema(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const s = raw as JsonSchemaObject;
  return s.type === 'null' || s.const === null;
}

function convertProperty(
  raw: unknown,
  root: JsonSchemaObject,
  depth: number,
  seenRefs: Set<string>,
): z.ZodType {
  if (depth > 10 || typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return z.unknown();
  }
  const schema = raw as JsonSchemaObject;
  const description = typeof schema.description === 'string' ? schema.description : undefined;

  const wrap = (zodType: z.ZodType): z.ZodType =>
    description ? zodType.describe(description) : zodType;

  // Local $ref resolution (e.g. #/$defs/MyModel or #/definitions/MyModel)
  if (typeof schema.$ref === 'string') {
    if (seenRefs.has(schema.$ref)) return wrap(z.unknown());
    const target = resolveLocalRef(schema.$ref, root);
    if (!target) return wrap(z.unknown());
    const nextSeen = new Set(seenRefs);
    nextSeen.add(schema.$ref);
    const resolved = convertProperty(target, root, depth + 1, nextSeen);
    return description ? resolved.describe(description) : resolved;
  }

  // `const` literal
  if ('const' in schema) {
    const val = schema.const;
    if (
      typeof val === 'string' ||
      typeof val === 'number' ||
      typeof val === 'boolean' ||
      val === null
    ) {
      return wrap(z.literal(val));
    }
  }

  // `enum` values
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const allStrings = schema.enum.every((v): v is string => typeof v === 'string');
    if (allStrings) {
      return wrap(z.enum(schema.enum as [string, ...string[]]));
    }
    const literals: z.ZodType[] = [];
    for (const item of schema.enum) {
      if (
        typeof item === 'string' ||
        typeof item === 'number' ||
        typeof item === 'boolean' ||
        item === null
      ) {
        literals.push(z.literal(item));
      }
    }
    if (literals.length === 1) return wrap(literals[0] as z.ZodType);
    if (literals.length >= 2) {
      return wrap(z.union(literals as [z.ZodType, z.ZodType, ...z.ZodType[]]));
    }
  }

  // `anyOf` / `oneOf` (including Pydantic / FastMCP Optional[T] => anyOf: [T, { type: "null" }])
  const variants = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (variants && variants.length > 0) {
    const hasNull = variants.some(isNullSchema);
    const nonNull = variants.filter((v) => !isNullSchema(v));
    if (nonNull.length === 0) return wrap(z.null());
    const converted = nonNull.map((v) => convertProperty(v, root, depth + 1, seenRefs));
    const base =
      converted.length === 1
        ? (converted[0] as z.ZodType)
        : z.union(converted as [z.ZodType, z.ZodType, ...z.ZodType[]]);
    return wrap(hasNull ? base.nullable() : base);
  }

  // `allOf`: merge object properties when possible
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    if (schema.allOf.length === 1) {
      const only = convertProperty(schema.allOf[0], root, depth + 1, seenRefs);
      return description ? only.describe(description) : only;
    }
    const mergedProps: Record<string, unknown> = {};
    const mergedRequired = new Set<string>();
    let allObjects = true;
    for (const part of schema.allOf) {
      const expanded =
        typeof part === 'object' &&
        part !== null &&
        typeof (part as JsonSchemaObject).$ref === 'string'
          ? resolveLocalRef((part as JsonSchemaObject).$ref as string, root)
          : (part as JsonSchemaObject | undefined);
      if (
        !expanded ||
        typeof expanded !== 'object' ||
        (expanded.type !== 'object' && typeof expanded.properties !== 'object')
      ) {
        allObjects = false;
        break;
      }
      if (typeof expanded.properties === 'object' && expanded.properties !== null) {
        Object.assign(mergedProps, expanded.properties);
      }
      if (Array.isArray(expanded.required)) {
        for (const r of expanded.required) {
          if (typeof r === 'string') mergedRequired.add(r);
        }
      }
    }
    if (allObjects) {
      return convertProperty(
        {
          type: 'object',
          properties: mergedProps,
          required: [...mergedRequired],
          ...(description ? { description } : {}),
        },
        root,
        depth + 1,
        seenRefs,
      );
    }
  }

  const typeArray = Array.isArray(schema.type) ? schema.type : undefined;
  const nullableByType = Boolean(typeArray?.includes('null')) || schema.nullable === true;
  const nonNullTypes = typeArray
    ? typeArray.filter((t): t is string => typeof t === 'string' && t !== 'null')
    : typeof schema.type === 'string'
      ? [schema.type]
      : typeof schema.properties === 'object' && schema.properties !== null
        ? ['object']
        : [];

  const convertSingleType = (t: string): z.ZodType => {
    switch (t) {
      case 'null':
        return z.null();
      case 'string':
        return z.string();
      case 'integer':
        return z.number().int();
      case 'number':
        return z.number();
      case 'boolean':
        return z.boolean();
      case 'array': {
        const itemSchema = schema.items
          ? convertProperty(schema.items, root, depth + 1, seenRefs)
          : z.unknown();
        return z.array(itemSchema);
      }
      case 'object': {
        const props = schema.properties;
        if (typeof props === 'object' && props !== null && !Array.isArray(props)) {
          const required = new Set(
            Array.isArray(schema.required)
              ? schema.required.filter((k): k is string => typeof k === 'string')
              : [],
          );
          const shape: Record<string, z.ZodType> = {};
          for (const [key, propSchema] of Object.entries(props as Record<string, unknown>)) {
            const converted = convertProperty(propSchema, root, depth + 1, seenRefs);
            shape[key] = required.has(key) ? converted : converted.optional();
          }
          const obj = z.object(shape);
          if (schema.additionalProperties === true) {
            return obj.passthrough();
          }
          if (
            typeof schema.additionalProperties === 'object' &&
            schema.additionalProperties !== null &&
            !Array.isArray(schema.additionalProperties)
          ) {
            return obj.catchall(
              convertProperty(schema.additionalProperties, root, depth + 1, seenRefs),
            );
          }
          return obj;
        }
        if (
          typeof schema.additionalProperties === 'object' &&
          schema.additionalProperties !== null &&
          !Array.isArray(schema.additionalProperties)
        ) {
          return z.record(
            z.string(),
            convertProperty(schema.additionalProperties, root, depth + 1, seenRefs),
          );
        }
        return z.record(z.string(), z.unknown());
      }
      default:
        return z.unknown();
    }
  };

  if (nonNullTypes.length === 0) {
    return wrap(nullableByType ? z.null() : z.unknown());
  }

  const convertedTypes = nonNullTypes.map(convertSingleType);
  const base =
    convertedTypes.length === 1
      ? (convertedTypes[0] as z.ZodType)
      : z.union(convertedTypes as [z.ZodType, z.ZodType, ...z.ZodType[]]);
  return wrap(nullableByType ? base.nullable() : base);
}

/**
 * Converts an MCP tool's JSON Schema `inputSchema` into a Zod schema compatible with
 * `@wecle/ari-kernel`, supporting `$ref`/`$defs`, `anyOf`/`oneOf`, nullable types, enums, and
 * `additionalProperties`.
 */
export function jsonSchemaToZod(inputSchema: unknown): z.ZodType {
  if (typeof inputSchema !== 'object' || inputSchema === null || Array.isArray(inputSchema)) {
    return z.object({});
  }
  const record = inputSchema as JsonSchemaObject;
  if (
    record.type === 'object' ||
    typeof record.properties === 'object' ||
    typeof record.$ref === 'string' ||
    Array.isArray(record.allOf)
  ) {
    const normalized: JsonSchemaObject =
      record.type === undefined && typeof record.properties === 'object'
        ? { ...record, type: 'object' }
        : record;
    return convertProperty(normalized, record, 0, new Set());
  }
  return z.object({});
}

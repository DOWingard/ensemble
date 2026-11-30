// Checks a tool's arguments against its JSON Schema before the tool sees them. Only the subset
// tool schemas here use is understood: type, properties, required, additionalProperties: false,
// enum, minimum, maximum, minLength, maxLength, items, minItems, maxItems and oneOf (exactly one
// branch must fit). `description` and `default` are documentation and are ignored.
//
// Part of the MCP core: it imports nothing from the application, so the core can move to a shared
// package as it is.

export type JsonSchema = {
  type?: SchemaType | SchemaType[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean;
  enum?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  oneOf?: JsonSchema[];
  description?: string;
  default?: unknown;
};
type SchemaType = 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'null';

const KEYWORDS = new Set(['type', 'properties', 'required', 'additionalProperties', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'items', 'minItems', 'maxItems', 'oneOf', 'description', 'default']);
const TYPES = new Set<string>(['object', 'string', 'number', 'integer', 'boolean', 'array', 'null']);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const typeOf = (v: unknown): SchemaType | 'other' => {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isFinite(v) ? (Number.isInteger(v) ? 'integer' : 'number') : 'other';
  if (typeof v === 'string' || typeof v === 'boolean' || typeof v === 'object') return typeof v as SchemaType;
  return 'other';
};

const fits = (want: SchemaType, got: SchemaType | 'other') => want === got || (want === 'number' && got === 'integer');

const where = (path: string) => path || 'the arguments';
const show = (v: unknown) => (typeof v === 'string' ? `"${v.length > 40 ? `${v.slice(0, 40)}…` : v}"` : JSON.stringify(v));

/**
 * What is wrong with `value` under `schema`, one sentence per problem, each naming the field
 * (`trim.in`, `include[0]`). An empty list means the value fits. Time is linear in the size of the
 * value (oneOf multiplies by its number of branches).
 */
export const validate = (schema: JsonSchema, value: unknown, path = ''): string[] => {
  const problems: string[] = [];
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const got = typeOf(value);
    if (!types.some((t) => fits(t, got))) {
      problems.push(`${where(path)}: must be ${types.map((t) => (t === 'integer' ? 'a whole number' : t === 'array' ? 'a list' : t === 'object' ? 'an object' : `a ${t}`)).join(' or ')}`);
      return problems;
    }
  }
  if (schema.enum && !schema.enum.some((e) => e === value)) {
    problems.push(`${where(path)}: must be one of ${schema.enum.map(show).join(', ')}`);
    return problems;
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) problems.push(`${where(path)}: must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) problems.push(`${where(path)}: must be at most ${schema.maximum}`);
  }
  if (typeof value === 'string') {
    // Length in code points, as a person counts characters.
    const n = [...value].length;
    if (schema.minLength !== undefined && n < schema.minLength) problems.push(`${where(path)}: must have at least ${schema.minLength} character${schema.minLength === 1 ? '' : 's'}`);
    if (schema.maxLength !== undefined && n > schema.maxLength) problems.push(`${where(path)}: must have at most ${schema.maxLength} characters`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) problems.push(`${where(path)}: must have at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) problems.push(`${where(path)}: must have at most ${schema.maxItems} item${schema.maxItems === 1 ? '' : 's'}`);
    if (schema.items) value.forEach((item, i) => problems.push(...validate(schema.items as JsonSchema, item, `${path}[${i}]`)));
  }
  if (isRecord(value)) {
    for (const key of schema.required ?? []) if (!(key in value) || value[key] === undefined) problems.push(`${path ? `${path}.` : ''}${key}: is required`);
    const props = schema.properties ?? {};
    for (const [key, v] of Object.entries(value)) {
      const sub = Object.prototype.hasOwnProperty.call(props, key) ? props[key] : undefined;
      if (sub) problems.push(...validate(sub, v, path ? `${path}.${key}` : key));
      else if (schema.additionalProperties === false) problems.push(`${where(path)}: unknown field ${show(key)}`);
    }
  }
  if (schema.oneOf) {
    const fitting = schema.oneOf.filter((branch) => validate(branch, value, path).length === 0).length;
    if (fitting !== 1) problems.push(`${where(path)}: must match exactly one of ${schema.oneOf.length} forms (it matches ${fitting})`);
  }
  return problems;
};

/**
 * What is wrong with a schema itself: a keyword this validator does not understand, or a value of
 * the wrong shape. Checked when a tool is registered, so a typo fails at start-up instead of
 * silently accepting anything.
 */
export const schemaProblems = (schema: unknown, path = 'inputSchema'): string[] => {
  if (!isRecord(schema)) return [`${path}: must be an object`];
  const problems: string[] = [];
  for (const [key, v] of Object.entries(schema)) {
    if (!KEYWORDS.has(key)) {
      problems.push(`${path}: the keyword "${key}" is not supported`);
      continue;
    }
    if (key === 'type') {
      const types = Array.isArray(v) ? v : [v];
      if (!types.length || types.some((t) => typeof t !== 'string' || !TYPES.has(t))) problems.push(`${path}.type: unknown type ${JSON.stringify(v)}`);
    } else if (key === 'properties') {
      if (!isRecord(v)) problems.push(`${path}.properties: must be an object`);
      else for (const [name, sub] of Object.entries(v)) problems.push(...schemaProblems(sub, `${path}.properties.${name}`));
    } else if (key === 'items') problems.push(...schemaProblems(v, `${path}.items`));
    else if (key === 'oneOf') {
      if (!Array.isArray(v) || v.length < 2) problems.push(`${path}.oneOf: must list at least two forms`);
      else v.forEach((sub, i) => problems.push(...schemaProblems(sub, `${path}.oneOf[${i}]`)));
    } else if (key === 'required') {
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) problems.push(`${path}.required: must be a list of names`);
    } else if (key === 'enum') {
      if (!Array.isArray(v) || !v.length) problems.push(`${path}.enum: must be a non-empty list`);
    } else if (key === 'additionalProperties') {
      if (v !== false && v !== true) problems.push(`${path}.additionalProperties: only true or false is supported`);
    } else if (key !== 'description' && key !== 'default' && (typeof v !== 'number' || !Number.isFinite(v))) problems.push(`${path}.${key}: must be a number`);
  }
  return problems;
};

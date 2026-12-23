/**
 * Zero-dependency, bounded local JSON Schema validator for SUB/SWITCH.
 *
 * Strictly allow-lists keywords, enforces maxDepth / maxNodes / maxBytes budgets,
 * forbids remote `$ref`, and fails closed on unsupported keywords.
 */

export const ALLOWED_SCHEMA_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'items',
  'enum',
  'additionalProperties',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
]);

export const DEFAULT_MAX_DEPTH = 8;
export const DEFAULT_MAX_NODES = 500;
export const DEFAULT_MAX_BYTES = 65_536;

function jsonTypeOf(val) {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  return typeof val;
}

/**
 * Validate a schema object against the keyword allow-list and safety budgets.
 */
export function lintSchema(schema, { maxDepth = DEFAULT_MAX_DEPTH, maxNodes = DEFAULT_MAX_NODES } = {}) {
  const errors = [];
  let nodes = 0;

  function visit(node, path, depth) {
    if (depth > maxDepth) {
      errors.push(`${path}: schema depth exceeds maxDepth (${maxDepth})`);
      return;
    }
    nodes += 1;
    if (nodes > maxNodes) {
      errors.push(`${path}: schema node count exceeds maxNodes (${maxNodes})`);
      return;
    }
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      errors.push(`${path}: schema must be a plain object`);
      return;
    }
    for (const key of Object.keys(node)) {
      if (!ALLOWED_SCHEMA_KEYWORDS.has(key)) {
        errors.push(`${path}: unsupported schema keyword "${key}"`);
      }
    }
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
      for (const [k, v] of Object.entries(node.properties)) {
        visit(v, `${path}.properties.${k}`, depth + 1);
      }
    }
    if (node.items !== undefined) {
      visit(node.items, `${path}.items`, depth + 1);
    }
  }

  visit(schema, '$', 0);
  return { ok: errors.length === 0, errors };
}

/**
 * Validate a parsed JSON value against a bounded local schema.
 *
 * @returns {{ ok: boolean, errors: string[], reason?: string }}
 */
export function validateJsonAgainstSchema(
  value,
  schema,
  {
    maxDepth = DEFAULT_MAX_DEPTH,
    maxNodes = DEFAULT_MAX_NODES,
    maxBytes = DEFAULT_MAX_BYTES,
  } = {}
) {
  const schemaCheck = lintSchema(schema, { maxDepth, maxNodes });
  if (!schemaCheck.ok) {
    return { ok: false, reason: 'unsupported_schema', errors: schemaCheck.errors };
  }

  let byteSize = 0;
  try {
    byteSize = Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return { ok: false, reason: 'response_invalid_json', errors: ['Value is not JSON-serializable'] };
  }
  if (byteSize > maxBytes) {
    return { ok: false, reason: 'schema_budget_exceeded', errors: [`Response exceeds maxBytes (${maxBytes})`] };
  }

  const errors = [];
  let visited = 0;

  function check(val, s, path, depth) {
    if (depth > maxDepth) {
      errors.push(`${path}: exceeded maxDepth (${maxDepth})`);
      return;
    }
    visited += 1;
    if (visited > maxNodes) {
      errors.push(`${path}: exceeded maxNodes (${maxNodes})`);
      return;
    }
    const actualType = jsonTypeOf(val);
    if (s.type !== undefined) {
      const allowedTypes = Array.isArray(s.type) ? s.type : [s.type];
      const matches = allowedTypes.some((t) => {
        if (t === 'integer') return actualType === 'number' && Number.isInteger(val);
        return actualType === t;
      });
      if (!matches) {
        errors.push(`${path}: expected type ${allowedTypes.join('|')}, got ${actualType}`);
        return;
      }
    }
    if (Array.isArray(s.enum)) {
      const match = s.enum.some((e) => e === val || (typeof e === 'object' && e !== null && JSON.stringify(e) === JSON.stringify(val)));
      if (!match) errors.push(`${path}: value not in enum`);
    }
    if (actualType === 'string') {
      if (Number.isFinite(s.minLength) && val.length < s.minLength) {
        errors.push(`${path}: string length ${val.length} < minLength ${s.minLength}`);
      }
      if (Number.isFinite(s.maxLength) && val.length > s.maxLength) {
        errors.push(`${path}: string length ${val.length} > maxLength ${s.maxLength}`);
      }
    }
    if (actualType === 'number') {
      if (Number.isFinite(s.minimum) && val < s.minimum) {
        errors.push(`${path}: number ${val} < minimum ${s.minimum}`);
      }
      if (Number.isFinite(s.maximum) && val > s.maximum) {
        errors.push(`${path}: number ${val} > maximum ${s.maximum}`);
      }
    }
    if (actualType === 'array' && s.items) {
      for (let i = 0; i < val.length; i += 1) {
        check(val[i], s.items, `${path}[${i}]`, depth + 1);
      }
    }
    if (actualType === 'object') {
      const props = s.properties && typeof s.properties === 'object' ? s.properties : {};
      if (Array.isArray(s.required)) {
        for (const reqKey of s.required) {
          if (!Object.prototype.hasOwnProperty.call(val, reqKey)) {
            errors.push(`${path}: missing required property "${reqKey}"`);
          }
        }
      }
      for (const [k, v] of Object.entries(val)) {
        if (Object.prototype.hasOwnProperty.call(props, k)) {
          check(v, props[k], `${path}.${k}`, depth + 1);
        } else if (s.additionalProperties === false) {
          errors.push(`${path}: unexpected additional property "${k}"`);
        }
      }
    }
  }

  check(value, schema, '$', 0);
  return { ok: errors.length === 0, ...(errors.length > 0 ? { reason: 'response_schema_mismatch' } : {}), errors };
}

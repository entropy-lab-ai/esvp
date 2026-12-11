// Minimal JSON Schema 2020-12 validator, zero dependencies.
//
// It implements exactly the keywords protocols/esvp/v1/schema.json uses: $ref (local
// "#/$defs/..." only), type, const, enum, pattern, minLength, minimum, maximum, required,
// properties, additionalProperties, items, prefixItems, minItems, maxItems, allOf, anyOf,
// oneOf, not, if/then/else and dependentRequired. Annotations (description, examples,
// title) are ignored. Unknown keywords are ignored, as the specification requires.

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value; // string, boolean, object
}

function matchesType(value, type) {
  const actual = typeOf(value);
  if (type === "number") return actual === "number" || actual === "integer";
  return actual === type;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

function resolveRef(root, ref) {
  if (!ref.startsWith("#/")) throw new Error(`schema-lite: only local $ref is supported (${ref})`);
  let node = root;
  for (const raw of ref.slice(2).split("/")) {
    const part = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    node = node?.[part];
    if (node === undefined) throw new Error(`schema-lite: unresolved $ref ${ref}`);
  }
  return node;
}

const patternCache = new Map();
function regex(pattern) {
  let re = patternCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern, "u");
    patternCache.set(pattern, re);
  }
  return re;
}

/**
 * Validates `value` against `schema` (a sub-schema of `root`).
 * @returns {Array<{path: string, message: string}>} empty when valid
 */
export function validateSchema(schema, value, root = schema, path = "") {
  const errors = [];
  const fail = (message, at = path) => errors.push({ path: at || "/", message });
  if (schema === true) return errors;
  if (schema === false) {
    fail("no value is allowed here");
    return errors;
  }
  if (!schema || typeof schema !== "object") return errors;

  if (schema.$ref) errors.push(...validateSchema(resolveRef(root, schema.$ref), value, root, path));

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      fail(`expected type ${types.join("|")}, found ${typeOf(value)}`);
      return errors; // the remaining keywords would only repeat the type error
    }
  }
  if (Object.hasOwn(schema, "const") && !deepEqual(value, schema.const)) fail(`expected ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((v) => deepEqual(v, value))) fail(`expected one of ${JSON.stringify(schema.enum)}`);

  if (typeof value === "string") {
    if (schema.minLength !== undefined && [...value].length < schema.minLength) fail(`shorter than ${schema.minLength}`);
    if (schema.pattern !== undefined && !regex(schema.pattern).test(value)) fail(`does not match ${schema.pattern}`);
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) fail(`below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) fail(`above maximum ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail(`fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail(`more than ${schema.maxItems} items`);
    const prefix = schema.prefixItems || [];
    prefix.forEach((s, i) => {
      if (i < value.length) errors.push(...validateSchema(s, value[i], root, `${path}/${i}`));
    });
    if (schema.items !== undefined) {
      for (let i = prefix.length; i < value.length; i += 1) errors.push(...validateSchema(schema.items, value[i], root, `${path}/${i}`));
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key)) fail(`missing required member "${key}"`);
    }
    for (const [key, deps] of Object.entries(schema.dependentRequired || {})) {
      if (Object.hasOwn(value, key)) {
        for (const dep of deps) if (!Object.hasOwn(value, dep)) fail(`"${key}" requires "${dep}"`);
      }
    }
    const props = schema.properties || {};
    for (const [key, sub] of Object.entries(props)) {
      if (Object.hasOwn(value, key)) errors.push(...validateSchema(sub, value[key], root, `${path}/${key}`));
    }
    if (schema.additionalProperties !== undefined) {
      for (const key of Object.keys(value)) {
        if (Object.hasOwn(props, key)) continue;
        errors.push(...validateSchema(schema.additionalProperties, value[key], root, `${path}/${key}`));
      }
    }
  }

  for (const sub of schema.allOf || []) errors.push(...validateSchema(sub, value, root, path));
  if (schema.anyOf && !schema.anyOf.some((sub) => validateSchema(sub, value, root, path).length === 0)) {
    fail("matches none of anyOf");
  }
  if (schema.oneOf) {
    const n = schema.oneOf.filter((sub) => validateSchema(sub, value, root, path).length === 0).length;
    if (n !== 1) fail(`matches ${n} of oneOf, expected exactly 1`);
  }
  if (schema.not !== undefined && validateSchema(schema.not, value, root, path).length === 0) fail("matches a forbidden schema");
  if (schema.if !== undefined) {
    const holds = validateSchema(schema.if, value, root, path).length === 0;
    if (holds && schema.then !== undefined) errors.push(...validateSchema(schema.then, value, root, path));
    if (!holds && schema.else !== undefined) errors.push(...validateSchema(schema.else, value, root, path));
  }
  return errors;
}

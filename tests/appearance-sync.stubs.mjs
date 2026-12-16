// Test-only stubs for the three platform packages dsh-appearance-sync's host
// half imports at runtime. The development checkout and the CI image have no
// node_modules for a seed plugin, so the resolver maps every one of those
// specifiers here. Each stub answers exactly the surface the plugin uses:
//
// - '@deepseek-ai/schemastery' (default export): enough of the builder chain
//   to build the plugin's Config, no validation.
// - 'zod' (named export `z`): chainable schema builders whose `safeParse`
//   rejects null and accepts everything else — the one behavior
//   defineDomain() checks at module load.
// - '@deepseek-ai/dsh-storage-domain' (named exports): defineDomain() with
//   the real package's load-time validations (unit name, version, table
//   names, the null-accepting-global guard) and domainTable().
//
// The tests assert the plugin's own behavior on top of these; the storage
// backend and the schema validation engine themselves belong to their own
// packages' suites.

/* ----- @deepseek-ai/schemastery (default export) ----- */

const chainable = () => {
  const value = () => chainable();
  return new Proxy(value, { get: () => chainable(), apply: () => chainable() });
};

const schemastery = {
  object: (shape) => ({ shape, default: () => ({ shape }), description: () => ({ shape }) }),
  string: chainable,
  boolean: chainable,
  number: chainable,
};

/* ----- zod (named export `z`) ----- */

const stubSchema = () => ({
  safeParse: (value) => ({ success: value !== null && value !== undefined, value }),
});

const stubChain = () => {
  const schema = stubSchema();
  for (const method of ['int', 'min', 'max', 'nullable', 'optional', 'describe']) {
    schema[method] = () => stubChain();
  }
  return schema;
};

export const z = {
  object: () => stubSchema(),
  literal: () => stubSchema(),
  number: () => stubChain(),
  string: () => stubChain(),
  boolean: () => stubChain(),
  record: () => stubChain(),
  any: () => stubSchema(),
};

/* ----- @deepseek-ai/dsh-storage-domain (named exports) ----- */

const UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/;

export function defineDomain(spec) {
  if (!UNIT_NAME_RE.test(spec.name)) {
    throw new Error(`domain name '${spec.name}' must match ${UNIT_NAME_RE}`);
  }
  if (!Number.isInteger(spec.version) || spec.version < 0) {
    throw new Error(`domain '${spec.name}' version must be a non-negative integer, got ${spec.version}`);
  }
  for (const table of Object.keys(spec.tables ?? {})) {
    if (!UNIT_NAME_RE.test(table)) {
      throw new Error(`domain '${spec.name}' table name '${table}' must match ${UNIT_NAME_RE}`);
    }
  }
  if (spec.global !== undefined && spec.global.schema.safeParse(null).success) {
    throw new Error(`domain '${spec.name}' global schema must not accept null`);
  }
  return spec;
}

export function domainTable(schema) {
  return { schema };
}

export default schemastery;
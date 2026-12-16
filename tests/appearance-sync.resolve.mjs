// Test-only resolution hook: the plugin's host half imports the platform's
// schema, zod, and storage-domain packages at runtime, and neither the
// development checkout nor the CI image has node_modules for a seed plugin.
// Map those specifiers to the local stubs so the host half can be unit-tested
// here. The client half is exercised through its own browser fake and needs
// no resolution at all.
export async function resolve(specifier, context, next) {
  if (
    specifier === '@deepseek-ai/schemastery'
    || specifier === 'zod'
    || specifier === '@deepseek-ai/dsh-storage-domain'
  ) {
    return { url: new URL('./appearance-sync.stubs.mjs', import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
}
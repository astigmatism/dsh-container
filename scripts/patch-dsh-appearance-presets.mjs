#!/usr/bin/env node
/**
 * Add the "Spectrum" appearance presets to dsh-ui-appearance@0.1.32.
 *
 * The upstream bundle hardcodes its starter catalogs: `LIGHT_PRESETS`
 * (default, dawn, sky, mint, sakura, clay) and `DARK_PRESETS` (default,
 * midnight, ocean, forest, rose, monochrome), with per-preset labels in the
 * bundled zh/en locale tables. The Settings → Appearance row renders the
 * catalog matching the active mode tab, and every other token (label
 * hierarchy, hover/active states, bubble ink, selection, borders, sidebar
 * fills) is derived from the six role colors by the bundle's own
 * WCAG-contrast mixing, so a preset only needs accent/background/panel/
 * input/text/border to inherit an accessible full theme.
 *
 * Upstream covers amber, blue, green, pink and gray (light) plus indigo,
 * cyan, green, pink and gray (dark). This patch extends both catalogs with
 * presets that fill the remaining hue families — red, orange, yellow,
 * yellow-green, teal, blue, violet, magenta and brown — following the same
 * color-selection recipe the upstream presets use:
 *
 *   - light presets: background *-50, panel *-100, input #ffffff, border
 *     *-200, text *-900, accent *-600 (the sky/mint/sakura construction);
 *   - dark presets: hue-tinted background at L*≈10-13, panel ≈10% lighter,
 *     input between background and panel, text a pale ~93% hue tint, border
 *     a mid-dark desaturated hue, and a pastel Material 200-300 accent (the
 *     midnight/ocean/forest/rose construction).
 *
 * The insertion points are the exact ends of the two catalog arrays (the
 * monochrome and clay entries) and the last `preset.*` key of each locale
 * table; all four anchors are verified unique in the 0.1.32 bundle. Each
 * insertion is idempotent via its marker id and fails loudly when an anchor
 * is missing (upstream drift) or when a future upstream release ships the
 * same id with different colors (collision). The package version stays
 * 0.1.32, so the `dsh-ui-appearance@0.1.32` inventory gates in check.sh and
 * verify.sh are unaffected.
 *
 * Drop this patch when upstream dsh-ui-appearance ships these presets (or a
 * catalog extension point) itself; the version guard then forces a deliberate
 * re-qualification.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MARKER = 'dsh-container-spectrum-presets-v1';
export const REQUIRED_VERSION = '0.1.32';
const DEFAULT_ROOT = '/opt/dsh-seed/profiles/web/node_modules/dsh-ui-appearance';

/**
 * The Spectrum catalog, in spectral order (hue wheel, warm → cool).
 * Colors follow the upstream recipe documented in the header.
 */
export const SPECTRUM_PRESETS = {
  dark: [
    { id: 'cinnabar', en: 'Cinnabar', zh: '辰砂', accent: '#e57373', background: '#2a1616', panel: '#372020', input: '#301b1b', text: '#f8e9e9', border: '#4e2c2c' },
    { id: 'ember', en: 'Ember', zh: '余烬', accent: '#ff8a65', background: '#241a16', panel: '#30231d', input: '#2a1e19', text: '#f6e9e3', border: '#4c332a' },
    { id: 'marigold', en: 'Marigold', zh: '万寿菊', accent: '#ffb74d', background: '#291c0e', panel: '#362717', input: '#2f2112', text: '#f9eedd', border: '#4d3a1f' },
    { id: 'umber', en: 'Umber', zh: '棕土', accent: '#a1887f', background: '#262019', panel: '#322b22', input: '#2c251d', text: '#f0e9e0', border: '#453b2e' },
    { id: 'citrine', en: 'Citrine', zh: '黄水晶', accent: '#ffd54f', background: '#262111', panel: '#332d1b', input: '#2c2616', text: '#f7f1dd', border: '#4a4223' },
    { id: 'moss', en: 'Moss', zh: '苔藓', accent: '#aed581', background: '#1a2312', panel: '#25301c', input: '#1f2917', text: '#edf2e2', border: '#384626' },
    { id: 'lagoon', en: 'Lagoon', zh: '泻湖', accent: '#4db6ac', background: '#0f2421', panel: '#163029', input: '#122a25', text: '#e2f2ee', border: '#24473f' },
    { id: 'sapphire', en: 'Sapphire', zh: '蓝宝石', accent: '#64b5f6', background: '#101e33', panel: '#182942', input: '#14233a', text: '#e2ebf8', border: '#253a5c' },
    { id: 'amethyst', en: 'Amethyst', zh: '紫晶', accent: '#b39ddb', background: '#221a2e', panel: '#2d2439', input: '#271f33', text: '#efe8f8', border: '#43355a' },
    { id: 'orchid', en: 'Orchid', zh: '兰花', accent: '#ce93d8', background: '#2e1530', panel: '#3b2140', input: '#341b38', text: '#f6e8f6', border: '#502f55' },
  ],
  light: [
    { id: 'poppy', en: 'Poppy', zh: '罂粟', accent: '#dc2626', background: '#fef2f2', panel: '#fee2e2', input: '#ffffff', text: '#7f1d1d', border: '#fecaca' },
    { id: 'tidepool', en: 'Tidepool', zh: '潮池', accent: '#0d9488', background: '#f0fdfa', panel: '#ccfbf1', input: '#ffffff', text: '#134e4a', border: '#99f6e4' },
    { id: 'wisteria', en: 'Wisteria', zh: '紫藤', accent: '#7c3aed', background: '#f5f3ff', panel: '#ede9fe', input: '#ffffff', text: '#4c1d95', border: '#ddd6fe' },
  ],
};

/** Exact ends of the two upstream catalog arrays in the 0.1.32 bundle. */
const DARK_ANCHOR
  = 'border: "#333338"\n\t\t\t\t},\n\t\t\t\tmode: "dark"\n\t\t\t}\n\t\t];';
const LIGHT_ANCHOR
  = 'border: "#e5e7eb"\n\t\t\t\t},\n\t\t\t\tmode: "light"\n\t\t\t}\n\t\t];';
/** Last `preset.*` key of each bundled locale table in the 0.1.32 bundle. */
const ZH_ANCHOR = '\t\t\t"preset.monochrome": "单色",';
const EN_ANCHOR = '\t\t\t"preset.monochrome": "Monochrome",';

function replaceOnce(source, before, after, label) {
  const index = source.indexOf(before);
  if (index < 0 || source.indexOf(before, index + before.length) !== -1) {
    throw new Error(`Cannot patch Appearance presets: expected one ${label} anchor`);
  }
  return source.slice(0, index) + after + source.slice(index + before.length);
}

/** One upstream-shaped preset object, tab-indented exactly like the bundle. */
function presetObject(preset, mode) {
  return [
    '\t\t\t{',
    `\t\t\t\tid: "${preset.id}",`,
    '\t\t\t\tcolors: {',
    `\t\t\t\t\taccent: "${preset.accent}",`,
    `\t\t\t\t\tbackground: "${preset.background}",`,
    `\t\t\t\t\tpanel: "${preset.panel}",`,
    `\t\t\t\t\tinput: "${preset.input}",`,
    `\t\t\t\t\ttext: "${preset.text}",`,
    `\t\t\t\t\tborder: "${preset.border}"`,
    '\t\t\t\t},',
    `\t\t\t\tmode: "${mode}"`,
    '\t\t\t}',
  ].join('\n');
}

/**
 * Insert catalog entries before an array's `];`, or verify they are already
 * there. The marker id makes the patch idempotent; a marker id present
 * without the exact expected block means a future upstream release collided
 * with our id, which must fail loudly instead of silently double-defining.
 */
function insertCatalog(source, anchor, markerId, entries, label) {
  const tail = '\n\t\t];';
  const head = anchor.slice(0, anchor.length - tail.length);
  const full = head + ',\n\t\t\t// ' + MARKER + ': ' + label + '\n'
    + entries.join(',\n') + tail;
  if (source.includes(markerId)) {
    if (!source.includes(full)) {
      throw new Error(
        `Appearance presets: ${markerId} exists but not as the Spectrum block; `
        + 'a future upstream release may have collided with this id',
      );
    }
    return source;
  }
  return replaceOnce(source, anchor, full, label);
}

/**
 * Extend both preset catalogs and both locale tables of the shipped bundle.
 * The locale tables share their `preset.*` keys, so their idempotence and
 * collision state is decided jointly: a `"preset.cinnabar"` key present
 * without both complete Spectrum label blocks means a future upstream
 * release shipped the same ids under different labels, which must fail
 * loudly rather than be silently out-voted by object-literal key precedence.
 * @param {string} input - The whole `lib/client.js`.
 * @returns {string} The patched source (unchanged when already patched).
 */
export function patchSource(input) {
  const allPresets = [...SPECTRUM_PRESETS.dark, ...SPECTRUM_PRESETS.light];
  const darkEntries = SPECTRUM_PRESETS.dark.map(p => presetObject(p, 'dark'));
  const lightEntries = SPECTRUM_PRESETS.light.map(p => presetObject(p, 'light'));
  const zhFull = ZH_ANCHOR + '\n'
    + allPresets.map(p => `\t\t\t"preset.${p.id}": "${p.zh}",`).join('\n');
  const enFull = EN_ANCHOR + '\n'
    + allPresets.map(p => `\t\t\t"preset.${p.id}": "${p.en}",`).join('\n');
  let source = insertCatalog(input, DARK_ANCHOR, 'id: "cinnabar"', darkEntries,
    'Spectrum dark presets: red, ember, orange, brown, gold, moss, teal, blue, violet, orchid');
  source = insertCatalog(source, LIGHT_ANCHOR, 'id: "poppy"', lightEntries,
    'Spectrum light presets: poppy, tidepool, wisteria');
  if (source.includes('"preset.cinnabar"')) {
    if (!source.includes(zhFull) || !source.includes(enFull)) {
      throw new Error(
        'Appearance presets: a "preset.cinnabar" label exists but not as the '
        + 'Spectrum block; a future upstream release may have collided with this id',
      );
    }
  } else {
    source = replaceOnce(source, ZH_ANCHOR, zhFull, 'Spectrum zh labels');
    source = replaceOnce(source, EN_ANCHOR, enFull, 'Spectrum en labels');
  }
  return source;
}

/**
 * Fail when the bundle does not carry the complete Spectrum catalog.
 * @param {string} input - The whole `lib/client.js`.
 * @returns {string} The same source.
 */
export function verifySource(input) {
  if (!input.includes(MARKER)) throw new Error(`${MARKER} is absent from the Appearance bundle`);
  for (const [mode, presets] of Object.entries(SPECTRUM_PRESETS)) {
    for (const preset of presets) {
      if (!input.includes(`id: "${preset.id}"`)) {
        throw new Error(`Spectrum ${mode} preset "${preset.id}" is absent`);
      }
      if (!input.includes(`"preset.${preset.id}": "${preset.zh}"`)
        || !input.includes(`"preset.${preset.id}": "${preset.en}"`)) {
        throw new Error(`Spectrum preset "${preset.id}" is missing a locale label`);
      }
    }
  }
  return input;
}

/** Compile the patched ES module without executing it. */
function assertEsModule(source, label) {
  const result = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: source, encoding: 'utf8', maxBuffer: 1 << 28,
  });
  if (result.status !== 0) {
    throw new Error(`${label} is not a valid ES module: ${(result.stderr || result.stdout || '').trim()}`);
  }
}

export async function main(argv = process.argv.slice(2)) {
  const check = argv.includes('--check');
  const profileIndex = argv.indexOf('--profile');
  const profileRoot = profileIndex === -1 ? undefined : argv[profileIndex + 1];
  const given = argv.find((argument, index) =>
    !argument.startsWith('--') && (profileIndex === -1 || index !== profileIndex + 1));
  const root = given
    ? resolve(given)
    : profileRoot
      ? resolve(profileRoot, 'node_modules/dsh-ui-appearance')
      : DEFAULT_ROOT;
  const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  if (manifest.version !== REQUIRED_VERSION) {
    throw new Error(
      `Spectrum presets require published ${REQUIRED_VERSION}, got ${manifest.version}; `
      + 're-qualify the catalog anchors before bumping',
    );
  }
  const target = resolve(root, 'lib/client.js');
  const before = await readFile(target, 'utf8');
  const after = patchSource(before);
  assertEsModule(after, `dsh-ui-appearance ${MARKER}`);
  if (before !== after) {
    if (check) throw new Error(`Spectrum presets are missing from ${target}`);
    await writeFile(target, after);
    // Prove the file that was written is the file the guard is in.
    verifySource(await readFile(target, 'utf8'));
  } else {
    verifySource(after);
  }
  console.log(
    `Verified ${MARKER} for ${manifest.name}@${manifest.version} `
    + `(${SPECTRUM_PRESETS.dark.length} dark + ${SPECTRUM_PRESETS.light.length} light presets).`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
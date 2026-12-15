import assert from "node:assert/strict";
import test from "node:test";

import {
  MARKER,
  SPECTRUM_PRESETS,
  patchSource,
  verifySource,
} from "../scripts/patch-dsh-appearance-presets.mjs";

// A miniature of the 0.1.32 bundle's catalog arrays and locale tables, with
// the exact anchors (tab indentation included) the patch script matches.
const sourceFixture = `
const LIGHT_PRESETS = [
\t\t\t{
\t\t\t\tid: "clay",
\t\t\t\tcolors: {
\t\t\t\t\taccent: "#4b5563",
\t\t\t\t\tbackground: "#f9fafb",
\t\t\t\t\tpanel: "#f3f4f6",
\t\t\t\t\tinput: "#ffffff",
\t\t\t\t\ttext: "#111827",
\t\t\t\t\tborder: "#e5e7eb"
\t\t\t\t},
\t\t\t\tmode: "light"
\t\t\t}
\t\t];
const DARK_PRESETS = [
\t\t\t{
\t\t\t\tid: "monochrome",
\t\t\t\tcolors: {
\t\t\t\t\taccent: "#b4b4b9",
\t\t\t\t\tbackground: "#17171a",
\t\t\t\t\tpanel: "#202025",
\t\t\t\t\tinput: "#1c1c20",
\t\t\t\t\ttext: "#eeeef0",
\t\t\t\t\tborder: "#333338"
\t\t\t\t},
\t\t\t\tmode: "dark"
\t\t\t}
\t\t];
const zh = {
\t\t\t"preset.monochrome": "单色",
\t\t\t"colors.title": "主题颜色"
\t\t};
const en = {
\t\t\t"preset.monochrome": "Monochrome",
\t\t\t"colors.title": "Theme colors"
\t\t};
`;

test("the catalog carries ten dark and three light presets with unique ids", () => {
  assert.equal(SPECTRUM_PRESETS.dark.length, 10);
  assert.equal(SPECTRUM_PRESETS.light.length, 3);
  const ids = [...SPECTRUM_PRESETS.dark, ...SPECTRUM_PRESETS.light].map(p => p.id);
  assert.equal(new Set(ids).size, ids.length, "preset ids must be unique");
  for (const preset of [...SPECTRUM_PRESETS.dark, ...SPECTRUM_PRESETS.light]) {
    for (const role of ["accent", "background", "panel", "input", "text", "border"]) {
      assert.match(preset[role], /^#[0-9a-f]{6}$/,
        `${preset.id}.${role} must be a six-digit hex color`);
    }
    assert.ok(preset.en && preset.zh, `${preset.id} needs both locale labels`);
  }
});

test("patchSource extends both catalogs and both locale tables", () => {
  const patched = patchSource(sourceFixture);
  assert.ok(patched.includes(MARKER), "the patch marker comment must be present");
  for (const [mode, presets] of Object.entries(SPECTRUM_PRESETS)) {
    for (const preset of presets) {
      assert.ok(patched.includes(`id: "${preset.id}"`), `${preset.id} must be added`);
      assert.ok(patched.includes(`mode: "${mode}"`), `${preset.id} must carry mode ${mode}`);
      for (const role of ["accent", "background", "panel", "input", "text", "border"]) {
        assert.ok(patched.includes(`${role}: "${preset[role]}"`),
          `${preset.id}.${role} must carry ${preset[role]}`);
      }
      assert.ok(patched.includes(`"preset.${preset.id}": "${preset.zh}"`),
        `${preset.id} needs a zh label`);
      assert.ok(patched.includes(`"preset.${preset.id}": "${preset.en}"`),
        `${preset.id} needs an en label`);
    }
  }
  // The upstream entries and anchors survive the insertion.
  assert.ok(patched.includes('id: "monochrome"'));
  assert.ok(patched.includes('id: "clay"'));
  assert.ok(patched.includes('"preset.monochrome": "单色"'));
  assert.ok(patched.includes('"preset.monochrome": "Monochrome"'));
});

test("the patched source keeps exactly one of each catalog array", () => {
  const patched = patchSource(sourceFixture);
  const darkArrays = patched.match(/mode: "dark"/g).length;
  const lightArrays = patched.match(/mode: "light"/g).length;
  assert.equal(darkArrays, SPECTRUM_PRESETS.dark.length + 1, "one dark mode per preset plus upstream monochrome");
  assert.equal(lightArrays, SPECTRUM_PRESETS.light.length + 1, "one light mode per preset plus upstream clay");
});

test("patchSource is idempotent", () => {
  const once = patchSource(sourceFixture);
  const twice = patchSource(once);
  assert.equal(twice, once);
});

test("verifySource accepts the patched source and rejects the pristine one", () => {
  const patched = patchSource(sourceFixture);
  assert.equal(verifySource(patched), patched);
  assert.throws(() => verifySource(sourceFixture), new RegExp(MARKER));
});

test("a drifted anchor fails loudly instead of patching nowhere", () => {
  const drifted = sourceFixture.replace('border: "#333338"', 'border: "#333340"');
  assert.throws(() => patchSource(drifted), /anchor/i);
  const driftedLight = sourceFixture.replace('border: "#e5e7eb"', 'border: "#e5e7ec"');
  assert.throws(() => patchSource(driftedLight), /anchor/i);
  const driftedZh = sourceFixture.replace('"preset.monochrome": "单色"', '"preset.monochrome": "mono"');
  assert.throws(() => patchSource(driftedZh), /anchor/i);
  const driftedEn = sourceFixture.replace('"preset.monochrome": "Monochrome"', '"preset.monochrome": "gray"');
  assert.throws(() => patchSource(driftedEn), /anchor/i);
});

test("an upstream id collision fails loudly instead of double-defining", () => {
  // A future upstream release ships its own "cinnabar" with different colors.
  const collided = sourceFixture.replace(
    '\t\t\t\tid: "monochrome",',
    '\t\t\t\tid: "cinnabar",\n\t\t\t\tcolors: {\n\t\t\t\t\taccent: "#ff0000"\n\t\t\t\t},\n\t\t\t\tmode: "dark"\n\t\t\t},\n\t\t\t{\n\t\t\t\tid: "monochrome",',
  );
  assert.throws(() => patchSource(collided), /collided|collision/i);
});

test("an upstream locale-label collision fails loudly", () => {
  const collided = sourceFixture.replace(
    '\t\t\t"preset.monochrome": "单色",',
    '\t\t\t"preset.cinnabar": "朱砂",\n\t\t\t"preset.monochrome": "单色",',
  );
  assert.throws(() => patchSource(collided), /collided|collision/i);
});
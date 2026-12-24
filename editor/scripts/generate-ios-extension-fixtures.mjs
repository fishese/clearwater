// Deterministically generate synthetic-only guided-field and AI render parity fixtures.
// Run with: node scripts/generate-ios-extension-fixtures.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const compile = (file) => ts.transpile(fs.readFileSync(path.join(root, file), 'utf8'), {
  module: ts.ModuleKind.ESNext,
  target: ts.ScriptTarget.ES2022,
});
const stripImports = (file) => compile(file).replace(/^import .*?;\s*$/gm, '');
const shared = await import(`data:text/javascript;base64,${Buffer.from([
  stripImports('src/core/bundled-models.ts'),
  stripImports('src/core/types.ts'),
  stripImports('src/core/neural-field.ts'),
  stripImports('src/core/engine.ts'),
].join('\n')).toString('base64')}`);

function makeSyntheticImage(width, height, seed) {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const wave = ((x * 13 + y * 23 + seed * 7 + ((x * y) % 29)) % 53) / 53;
      const edge = x > width / 2 ? 42 : 0;
      const r = Math.min(255, Math.round(14 + wave * 40 + edge));
      const g = Math.min(255, Math.round(68 + wave * 95 + (y > height / 2 ? 24 : 0)));
      const b = Math.min(255, Math.round(108 + wave * 110 - (edge / 2)));
      out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = 255;
    }
  }
  return out;
}

function makeFakeAIOutput(guide, size, mode) {
  const out = new Uint8ClampedArray(guide.length);
  const field = new Float32Array(size * size * 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const p = y * size + x, i = p * 4;
      const r = guide[i] / 255, g = guide[i + 1] / 255, b = guide[i + 2] / 255;
      const warmShift = mode === 'strong' ? 0.16 * (x / size) : 0.08 * (1 - y / size);
      const nr = Math.max(0, Math.min(1, r * 1.25 + 0.11 * g + warmShift));
      const ng = Math.max(0, Math.min(1, g * 0.94 + 0.02));
      const nb = Math.max(0, Math.min(1, b * 0.80));
      out[i] = Math.round(nr * 255);
      out[i + 1] = Math.round(ng * 255);
      out[i + 2] = Math.round(nb * 255);
      out[i + 3] = 255;
      field[p * 3] = out[i] / 255 - r;
      field[p * 3 + 1] = out[i + 1] / 255 - g;
      field[p * 3 + 2] = out[i + 2] / 255 - b;
    }
  }
  return { out, field };
}

const guideSize = 16;
const fullWidth = 32, fullHeight = 24;
const cases = [
  {
    name: 'wwe-default-with-followup',
    engine: 'wwe',
    strength: 0.8,
    balancedAfterAIStrength: 0.3,
    mode: 'mild',
    seed: 1,
    manual: { ...shared.DEFAULT_MANUAL },
  },
  {
    name: 'fivea-manual-sliders',
    engine: 'fivea',
    strength: 0.65,
    balancedAfterAIStrength: 0.45,
    mode: 'strong',
    seed: 5,
    manual: {
      warmth: 22, tint: -14, red: 11, exposure: 0.25,
      highlights: -18, shadows: 15, contrast: 12, haze: 16, vibrance: 18,
      neutral: [1.08, 0.96, 0.92],
    },
  },
  {
    name: 'wwe-no-followup',
    engine: 'wwe',
    strength: 1.0,
    balancedAfterAIStrength: 0,
    mode: 'strong',
    seed: 9,
    manual: { ...shared.DEFAULT_MANUAL, warmth: -10, contrast: -8, vibrance: -12 },
  },
];

const encodedCases = cases.map((c) => {
  const guide = makeSyntheticImage(guideSize, guideSize, c.seed);
  const full = makeSyntheticImage(fullWidth, fullHeight, c.seed + 3);
  const { out: aiOut, field } = makeFakeAIOutput(guide, guideSize, c.mode);
  const guided = shared.prepareGuidedField(guide, field, guideSize);
  const neuralBase = shared.transferField(full, fullWidth, fullHeight, guided);
  const analysis = shared.analyse(full, fullWidth, fullHeight);
  const guideTransferred = shared.transferField(guide, guideSize, guideSize, guided);
  const beforeManual = shared.renderPixels(guide, {
    version: 1,
    engine: c.engine,
    strength: c.strength,
    hints: { ...shared.DEFAULT_HINTS },
    auto: shared.suggest(analysis, { ...shared.DEFAULT_HINTS }, c.engine),
    manual: { ...shared.DEFAULT_MANUAL },
  }, guideTransferred);
  const aiAnalysis = shared.analyse(beforeManual, guideSize, guideSize);
  const followupAuto = c.balancedAfterAIStrength > 0 ? shared.suggest(aiAnalysis, { ...shared.DEFAULT_HINTS }, 'balanced') : undefined;
  const recipe = {
    version: 1,
    engine: c.engine,
    strength: c.strength,
    hints: { ...shared.DEFAULT_HINTS },
    auto: shared.suggest(analysis, { ...shared.DEFAULT_HINTS }, c.engine),
    manual: c.manual,
    ...(c.balancedAfterAIStrength > 0 ? { balancedAfterAI: { strength: c.balancedAfterAIStrength } } : {}),
  };
  const rendered = shared.renderPixels(full, recipe, neuralBase, followupAuto);
  const f32ToBase64 = (arr) => Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
  return {
    name: c.name,
    guideSize,
    fullWidth,
    fullHeight,
    guideRGBA: Buffer.from(guide).toString('base64'),
    guideTransferredRGBA: Buffer.from(guideTransferred).toString('base64'),
    aiOutputRGBA: Buffer.from(aiOut).toString('base64'),
    fieldF32: f32ToBase64(field),
    expectedCoefF32: f32ToBase64(guided.coef),
    fullRGBA: Buffer.from(full).toString('base64'),
    expectedNeuralBaseRGBA: Buffer.from(neuralBase).toString('base64'),
    expectedRenderedRGBA: Buffer.from(rendered).toString('base64'),
    analysis,
    aiAnalysis,
    recipe: {
      version: 1,
      engine: c.engine,
      strength: c.strength,
      balancedAfterAIEnabled: c.balancedAfterAIStrength > 0,
      balancedAfterAIStrength: c.balancedAfterAIStrength,
      hints: recipe.hints,
      manual: recipe.manual,
    },
  };
});

const target = path.join(root, 'ios', 'App', 'AppTests', 'guided-field-parity-fixtures.json');
fs.writeFileSync(target, `${JSON.stringify({ generatedFrom: 'src/core/neural-field.ts', cases: encodedCases }, null, 2)}\n`);
console.log(`Wrote ${encodedCases.length} synthetic guided-field parity fixtures to ${path.relative(root, target)}`);

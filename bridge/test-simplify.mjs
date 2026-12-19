// Test for bridge/simplify.mjs. Plain Node, no framework. Exit 1 on any failure.
//   node bridge/test-simplify.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { simplifyNodeResponse } from './simplify.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const input = JSON.parse(fs.readFileSync(path.join(dir, 'fixtures', 'rest-node.json'), 'utf8'));

let failed = 0;
const check = (cond, msg) => {
  if (cond) console.log('ok   - ' + msg);
  else { failed++; console.log('FAIL - ' + msg); }
};

const res = simplifyNodeResponse(input);
const { document: doc, globalVars, tokens, stats } = res;
// Hoisted styles are referenced by key string; resolve them for content checks.
const R = (v) => (typeof v === 'string' && Object.prototype.hasOwnProperty.call(globalVars.styles, v) ? globalVars.styles[v] : v);
const find = (node, id) => {
  if (!node) return undefined;
  if (node.id === id) return node;
  for (const c of node.children ?? []) { const f = find(c, id); if (f) return f; }
  return undefined;
};
const N = (id) => find(doc, id);
const hasKeyDeep = (obj, pred) => {
  if (Array.isArray(obj)) return obj.some((x) => hasKeyDeep(x, pred));
  if (obj && typeof obj === 'object') return Object.entries(obj).some(([k, v]) => pred(k, v) || hasKeyDeep(v, pred));
  return false;
};

// --- identity, order, hidden ---
check(doc.id === '10:1' && doc.name === 'Login Card' && doc.type === 'FRAME', 'root node keeps id, name, type');
check(JSON.stringify((doc.children ?? []).map((c) => c.id)) === JSON.stringify(['10:2', '10:3', '10:20', '10:6', '10:7', '10:30', '10:22']),
  'children keep original order and hidden child 10:5 is dropped');
check(!N('10:5'), 'hidden node (visible:false) absent by default');
const withHidden = simplifyNodeResponse(input, { includeHidden: true });
const hiddenNode = find(withHidden.document, '10:5');
check(hiddenNode && hiddenNode.visible === false, 'includeHidden:true keeps hidden node with visible:false');

// --- text ---
const title = N('10:2');
const tStyle = R(title.style);
check(title.characters === 'Sign in', 'TEXT keeps characters');
check(tStyle.fontFamily === 'Inter' && tStyle.fontWeight === 700 && tStyle.fontSize === 24 && tStyle.lineHeightPx === 32,
  'TEXT style keeps fontFamily, fontWeight, fontSize, lineHeightPx');
check(tStyle.textAlignHorizontal === 'LEFT' && tStyle.textAutoResize === 'HEIGHT' && tStyle.letterSpacing === -0.2,
  'TEXT style keeps alignment, autoResize, letterSpacing');
check(title.styleNames?.text === 'Headline/H1', 'TEXT node gets named text style "Headline/H1" from styles map');
check(title.boundVariables?.fontSize === 'font/size/headline', 'TEXT boundVariables fontSize -> token name');
check(R(title.fills)[0].token === 'text/primary', 'TEXT paint color bound to token "text/primary"');
check(title.style === N('10:22').style && typeof title.style === 'string', 'identical text style on 2 nodes is hoisted to one shared key');
const label = N('10:9');
check(label && R(label.style).lineHeightUnit === 'FONT_SIZE_%' && R(label.style).lineHeightPercentFontSize === 150,
  'non-px lineHeightUnit kept with lineHeightPercentFontSize');

// --- paints ---
const photo = N('10:4');
check(Array.isArray(photo.fills) && photo.fills.length === 3, 'single-use fills stay inline (array), hidden paint dropped');
check(JSON.stringify(photo.fills.map((p) => p.type)) === JSON.stringify(['IMAGE', 'GRADIENT_LINEAR', 'SOLID']),
  'paint order kept bottom-to-top: IMAGE, GRADIENT_LINEAR, SOLID');
const img = photo.fills[0];
check(img.imageRef === 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0' && img.scaleMode === 'FILL' && JSON.stringify(img.imageTransform) === '[[1,0,0],[0,1,0]]',
  'IMAGE paint keeps imageRef, scaleMode, imageTransform');
const grad = photo.fills[1];
check(grad.gradientStops?.[0].color === '#FFFFFF' && grad.gradientStops[0].position === 0 && grad.gradientStops[1].color === '#00000080',
  'GRADIENT stops keep hex colors and positions');
check(Array.isArray(grad.gradientHandlePositions) && grad.gradientHandlePositions.length === 3, 'GRADIENT keeps gradientHandlePositions');
check(grad.blendMode === 'MULTIPLY', 'paint blendMode MULTIPLY kept');
check(photo.fills[2].color === '#00000066', 'SOLID with paint opacity 0.4 -> #00000066 (opacity folded into hex)');
const badge = N('10:10');
check(R(badge.fills)[0].color === '#1E88E5' && R(badge.fills)[0].token === 'color/brand/primary',
  'SOLID hex #1E88E5 plus paint token "color/brand/primary"; hidden red paint dropped');

// --- strokes / corners / sizing ---
const card = doc;
check(R(card.strokes)[0].color === '#00000014' && card.strokeWeight === 1 && card.strokeAlign === 'INSIDE',
  'strokes keep hex (#00000014), strokeWeight, strokeAlign');
const dot2 = N('10:7');
check(JSON.stringify(dot2.individualStrokeWeights) === JSON.stringify({ top: 1, right: 1, bottom: 2, left: 1 }) && JSON.stringify(dot2.strokeDashes) === '[4,2]',
  'individualStrokeWeights and strokeDashes kept');
check(card.cornerRadius === 16 && card.boundVariables?.cornerRadius === 'radius/lg', 'cornerRadius kept, bound to token "radius/lg"');
check(JSON.stringify(photo.rectangleCornerRadii) === '[16,16,0,0]', 'rectangleCornerRadii kept');
check(N('10:20').clipsContent === true && card.clipsContent === undefined, 'clipsContent kept when true, dropped when false');

// --- layout ---
check(card.layoutMode === 'VERTICAL' && card.itemSpacing === 16 && card.paddingLeft === 24 && card.paddingBottom === 24,
  'auto layout keeps layoutMode, itemSpacing, padding');
check(card.primaryAxisAlignItems === undefined && card.counterAxisAlignItems === 'CENTER', 'default MIN alignment dropped, CENTER kept');
check(card.layoutSizingHorizontal === 'FIXED' && card.layoutSizingVertical === 'HUG', 'layoutSizing FIXED/HUG kept');
check(N('10:2').layoutSizingHorizontal === 'FILL', 'layoutSizing FILL kept on child');
check(card.width === 320 && card.height === 360, 'width/height taken from absoluteBoundingBox');
check(card.boundVariables?.itemSpacing === 'spacing/md', 'boundVariables itemSpacing -> token name');
check(card.boundVariables?.paddingTop === 'unresolved:VariableID:9:9', 'unresolved alias is marked unresolved:<id> (no crash)');
{
  const mixed = simplifyNodeResponse({ document: { id: '1:1', name: 'T', type: 'TEXT', characters: 'Agree to Terms', characterStyleOverrides: [0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1], styleOverrideTable: { 1: { fontWeight: 700 } } } }, {});
  check(mixed.document.characterStyleOverrides?.length === 14 && mixed.document.styleOverrideTable?.['1']?.fontWeight === 700, 'mixed-style text keeps characterStyleOverrides and styleOverrideTable');
}

// --- positioning ---
check(badge.layoutPositioning === 'ABSOLUTE' && badge.constraints?.horizontal === 'RIGHT' && badge.constraints?.vertical === 'TOP',
  'ABSOLUTE child keeps layoutPositioning and constraints');
check(badge.x === 232 && badge.y === 12, 'ABSOLUTE child x/y relative to parent (from relativeTransform)');
check(photo.x === 0 && photo.y === 0 && photo.constraints?.horizontal === 'SCALE', 'child of non-auto parent gets x/y and constraints');
check(dot2.x === undefined && dot2.constraints === undefined, 'child of auto-layout parent has no x/y or constraints');

// --- effects ---
const cardEffects = R(card.effects);
check(cardEffects.length === 1, 'invisible LAYER_BLUR dropped, visible DROP_SHADOW kept');
const ds = cardEffects[0];
check(ds.type === 'DROP_SHADOW' && ds.color === '#0000001F' && ds.spread === 2 && ds.radius === 12,
  'DROP_SHADOW keeps color hex (#0000001F), radius, spread');
check(JSON.stringify(ds.offset) === '{"x":0,"y":4}', 'DROP_SHADOW keeps offset');

// --- instances ---
const inst = N('10:3');
check(inst.componentId === '20:5' && inst.componentName === 'Size=Large, State=Default' && inst.componentSetName === 'Button/Primary',
  'INSTANCE resolves componentId to component and component set names');
check(inst.componentProperties?.label === 'Continue' && inst.componentProperties?.showIcon === false,
  'componentProperties keyed by name (id suffix stripped)');
check(Array.isArray(inst.overrides) && inst.overrides.length === 1, 'overrides kept');
check(inst.interactionsCount === 1, 'interactions reduced to a count');

// --- vector-only ---
const icon = N('10:30');
check(icon.exportAs === 'SVG' && icon.children === undefined && icon.width === 24 && icon.height === 24,
  'vector-only container: exportAs SVG, size kept, children dropped');

// --- named styles + dedup ---
check(card.styleNames?.effect === 'Elevation/Card', 'node effect style name from styles map');
const dot1 = N('10:6');
check(typeof dot1.fills === 'string' && globalVars.styles[dot1.fills] && dot1.styleNames?.fill === 'Brand/Primary',
  'fill used by 2+ nodes hoisted to globalVars.styles with a short key');
check(/^fill_\d+$/.test(dot1.fills) && /^text_\d+$/.test(title.style), 'hoisted keys use fill_N / text_N');
check(globalVars.styles[title.style].fontSize === 24, 'globalVars text style holds the style object');
check(typeof icon.fills === 'undefined', 'no fills on vector-only container');

// --- tokens ---
const tokNames = Object.keys(tokens).sort();
check(['spacing/md', 'radius/lg', 'text/primary', 'color/brand/primary', 'surface/default', 'font/size/headline'].every((t) => tokNames.includes(t)),
  'tokens include every used variable');
check(!tokNames.includes('color/unused'), 'tokens exclude unused variables');
check(tokens['spacing/md'].codeSyntax?.ANDROID === 'Spacing.md' && tokens['spacing/md'].collection === 'Spacing',
  'token entries keep collection and codeSyntax');

// --- noise ---
const noiseKeys = ['absoluteRenderBounds', 'relativeTransform', 'transitionNodeID', 'exportSettings', 'scrollBehavior', 'absoluteBoundingBox', 'styles'];
// globalVars.styles is the intended container (its key is named "styles"), so scan document and tokens only.
const scanned = { document: res.document, tokens: res.tokens };
check(!hasKeyDeep(scanned, (k) => noiseKeys.includes(k)), 'noise keys removed: ' + noiseKeys.join(', '));
check(!hasKeyDeep(scanned, (k, v) => k === 'opacity' && v === 1), 'default opacity 1 removed everywhere');
check(!hasKeyDeep(scanned, (k, v) => k === 'blendMode' && v === 'PASS_THROUGH'), 'node blendMode PASS_THROUGH removed');
check(!hasKeyDeep(scanned, (k, v) => k === 'visible' && v === true), 'visible:true removed');
check(!hasKeyDeep(res, (k, v) => Array.isArray(v) && v.length === 0), 'empty arrays removed');

// --- stats ---
const rawBytes = JSON.stringify(input).length;
check(stats.rawBytes === rawBytes, 'stats.rawBytes equals JSON.stringify(input).length');
check(stats.simplifiedBytes < rawBytes, 'stats.simplifiedBytes is smaller than rawBytes');
const pct = ((rawBytes - stats.simplifiedBytes) / rawBytes * 100).toFixed(1);
console.log(`bytes: raw ${rawBytes}, simplified ${stats.simplifiedBytes}, saved ${pct}%`);

// --- robustness ---
let noCrash = true;
try {
  simplifyNodeResponse({});
  simplifyNodeResponse({ document: { id: '1:1', name: 'x', type: 'WEIRD_NEW_TYPE', fills: 'nope', children: [null, { id: '2:2' }] } });
  simplifyNodeResponse(null);
} catch (e) { noCrash = false; console.log(e); }
check(noCrash, 'unknown node types and missing or odd fields do not crash');
check(simplifyNodeResponse({}).document === null, 'empty input gives document null');

if (failed) {
  console.log(`\n${failed} check(s) FAILED`);
  process.exit(1);
}
console.log('\nALL PASSED');

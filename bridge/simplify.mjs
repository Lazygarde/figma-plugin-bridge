// Simplified view of a get_node response (JSON_REST_V1 + plugin extras).
// Opt-in via figma_get_node format:'simplified'. Keeps everything needed to write UI,
// drops render/transform noise, dedups repeated styles. Node built-ins only.
//
//   simplifyNodeResponse(json, { includeHidden=false })
//     -> { document, globalVars: { styles }, tokens, stats: { rawBytes, simplifiedBytes } }

const VECTOR_TYPES = new Set(['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'LINE', 'ELLIPSE', 'POLYGON', 'REGULAR_POLYGON']);
// Node fields whose value is a reusable style object; repeated values are hoisted to globalVars.styles.
const STYLE_FIELDS = { fills: 'fill', strokes: 'stroke', effects: 'effect', style: 'text' };

export function simplifyNodeResponse(json, opts = {}) {
  const input = json ?? {};
  const ctx = {
    includeHidden: opts.includeHidden === true,
    variables: input.variables ?? {},
    components: input.components ?? {},
    componentSets: input.componentSets ?? {},
    styles: input.styles ?? {},
    usedTokens: new Map(),
  };
  const rawBytes = JSON.stringify(input).length;
  const document = input.document ? simplifyNode(input.document, null, ctx) : null;
  const globalVars = { styles: {} };
  if (document) dedupeStyles(document, globalVars.styles);
  const tokens = Object.fromEntries(ctx.usedTokens);
  const body = { document, globalVars, tokens };
  const simplifiedBytes = JSON.stringify(body).length;
  return { ...body, stats: { rawBytes, simplifiedBytes } };
}

function simplifyNode(node, parent, ctx) {
  if (!node || typeof node !== 'object') return null;
  const out = { id: node.id, name: node.name, type: node.type };
  if (node.visible === false) out.visible = false;
  addPlacement(out, node, parent);

  // Vector-only subtree (icon): keep size + position, export as SVG, drop children.
  if (isVectorOnly(node)) {
    out.exportAs = 'SVG';
    addSize(out, node);
    return out;
  }

  addSize(out, node);
  addLayout(out, node);
  addPaints(out, node, ctx);
  addCorners(out, node);
  addText(out, node, ctx);
  addInstance(out, node, ctx);
  addStyleNames(out, node, ctx);
  addBoundVariables(out, node, ctx);

  if (node.opacity !== undefined && node.opacity !== 1) out.opacity = node.opacity;
  if (node.blendMode && !['PASS_THROUGH', 'NORMAL'].includes(node.blendMode)) out.blendMode = node.blendMode;
  if (Array.isArray(node.interactions) && node.interactions.length) out.interactionsCount = node.interactions.length;

  const kids = Array.isArray(node.children) ? node.children.filter((c) => c && (ctx.includeHidden || c.visible !== false)) : [];
  if (kids.length) out.children = kids.map((c) => simplifyNode(c, node, ctx));
  return out;
}

function isVectorOnly(node) {
  if (!node || typeof node !== 'object') return false;
  if (VECTOR_TYPES.has(node.type)) return true;
  const kids = Array.isArray(node.children) ? node.children : [];
  return kids.length > 0 && kids.every(isVectorOnly);
}

const r2 = (v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v);
const isAutoLayout = (n) => n && (n.layoutMode === 'HORIZONTAL' || n.layoutMode === 'VERTICAL');

function addPlacement(out, node, parent) {
  if (!parent) return;
  const absolute = node.layoutPositioning === 'ABSOLUTE';
  if (absolute) out.layoutPositioning = 'ABSOLUTE';
  // x/y and constraints only matter when the parent does not place children itself.
  if (absolute || !isAutoLayout(parent)) {
    if (node.constraints) out.constraints = { vertical: node.constraints.vertical, horizontal: node.constraints.horizontal };
    if (Array.isArray(node.relativeTransform)) {
      out.x = r2(node.relativeTransform[0][2]);
      out.y = r2(node.relativeTransform[1][2]);
    }
  }
}

function addSize(out, node) {
  const w = node.absoluteBoundingBox?.width ?? node.size?.x;
  const h = node.absoluteBoundingBox?.height ?? node.size?.y;
  if (w !== undefined) out.width = r2(w);
  if (h !== undefined) out.height = r2(h);
}

function addLayout(out, node) {
  const auto = isAutoLayout(node);
  if (auto) {
    out.layoutMode = node.layoutMode;
    if (node.itemSpacing) out.itemSpacing = node.itemSpacing;
    if (node.counterAxisSpacing) out.counterAxisSpacing = node.counterAxisSpacing;
    for (const side of ['Left', 'Right', 'Top', 'Bottom']) {
      const v = node[`padding${side}`];
      if (v) out[`padding${side}`] = v;
    }
    if (node.primaryAxisAlignItems && node.primaryAxisAlignItems !== 'MIN') out.primaryAxisAlignItems = node.primaryAxisAlignItems;
    if (node.counterAxisAlignItems && node.counterAxisAlignItems !== 'MIN') out.counterAxisAlignItems = node.counterAxisAlignItems;
    if (node.layoutWrap === 'WRAP') out.layoutWrap = 'WRAP';
  }
  if (node.layoutSizingHorizontal) out.layoutSizingHorizontal = node.layoutSizingHorizontal;
  if (node.layoutSizingVertical) out.layoutSizingVertical = node.layoutSizingVertical;
  for (const k of ['minWidth', 'maxWidth', 'minHeight', 'maxHeight']) if (node[k] !== undefined) out[k] = node[k];
  if (node.layoutGrow) out.layoutGrow = node.layoutGrow;
  if (node.layoutAlign && node.layoutAlign !== 'INHERIT') out.layoutAlign = node.layoutAlign;
}

function addPaints(out, node, ctx) {
  const fills = simplifyPaints(node.fills, ctx);
  if (fills.length) out.fills = fills;
  const strokes = simplifyPaints(node.strokes, ctx);
  if (strokes.length) {
    out.strokes = strokes;
    if (node.strokeWeight !== undefined) out.strokeWeight = node.strokeWeight;
    if (node.individualStrokeWeights) out.individualStrokeWeights = node.individualStrokeWeights;
    if (node.strokeAlign) out.strokeAlign = node.strokeAlign;
    if (Array.isArray(node.strokeDashes) && node.strokeDashes.length) out.strokeDashes = node.strokeDashes;
  }
  const effects = (Array.isArray(node.effects) ? node.effects : []).filter((e) => e && e.visible !== false).map((e) => simplifyEffect(e, ctx));
  if (effects.length) out.effects = effects;
}

function simplifyPaints(paints, ctx) {
  if (!Array.isArray(paints)) return [];
  // Order preserved: first = bottom, last = on top.
  return paints.filter((p) => p && p.visible !== false).map((p) => simplifyPaint(p, ctx));
}

function simplifyPaint(p, ctx) {
  const out = { type: p.type };
  if (p.type === 'SOLID') {
    out.color = hexColor(p.color, p.opacity);
  } else if (typeof p.type === 'string' && p.type.startsWith('GRADIENT_')) {
    out.gradientStops = (p.gradientStops ?? []).map((s) => {
      const st = { color: hexColor(s.color), position: r2(s.position) };
      const tok = tokenName(s.boundVariables?.color, ctx);
      if (tok) st.token = tok;
      return st;
    });
    if (p.gradientHandlePositions) out.gradientHandlePositions = p.gradientHandlePositions;
    if (p.opacity !== undefined && p.opacity !== 1) out.opacity = p.opacity;
  } else if (p.type === 'IMAGE') {
    out.imageRef = p.imageRef;
    out.scaleMode = p.scaleMode;
    if (p.imageTransform) out.imageTransform = p.imageTransform;
    if (p.scalingFactor !== undefined) out.scalingFactor = p.scalingFactor;
    if (p.rotation) out.rotation = p.rotation;
    if (p.opacity !== undefined && p.opacity !== 1) out.opacity = p.opacity;
  } else {
    // Unknown paint type: keep what exists, never crash.
    if (p.color) out.color = hexColor(p.color, p.opacity);
  }
  if (p.blendMode && !['PASS_THROUGH', 'NORMAL'].includes(p.blendMode)) out.blendMode = p.blendMode;
  const tok = tokenName(p.boundVariables?.color, ctx);
  if (tok) out.token = tok;
  return out;
}

function simplifyEffect(e, ctx) {
  const out = { type: e.type };
  if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') {
    out.color = hexColor(e.color);
    out.offset = e.offset ?? { x: 0, y: 0 };
    out.radius = e.radius;
    if (e.spread) out.spread = e.spread;
    if (e.blendMode && e.blendMode !== 'NORMAL') out.blendMode = e.blendMode;
    const tok = tokenName(e.boundVariables?.color, ctx);
    if (tok) out.token = tok;
  } else {
    // LAYER_BLUR, BACKGROUND_BLUR, unknown: radius only.
    if (e.radius !== undefined) out.radius = e.radius;
  }
  return out;
}

function addCorners(out, node) {
  if (typeof node.cornerRadius === 'number' && node.cornerRadius !== 0) out.cornerRadius = node.cornerRadius;
  if (Array.isArray(node.rectangleCornerRadii) && node.rectangleCornerRadii.some((v) => v !== 0)) out.rectangleCornerRadii = node.rectangleCornerRadii;
  if (node.clipsContent === true) out.clipsContent = true;
}

function addText(out, node, ctx) {
  if (node.type !== 'TEXT') return;
  out.characters = node.characters;
  if (node.style) out.style = simplifyTextStyle(node.style);
  if (Array.isArray(node.characterStyleOverrides) && node.characterStyleOverrides.length) out.characterStyleOverrides = node.characterStyleOverrides;
  if (node.styleOverrideTable && Object.keys(node.styleOverrideTable).length) out.styleOverrideTable = node.styleOverrideTable;
}

function simplifyTextStyle(s) {
  const out = {};
  for (const k of ['fontFamily', 'fontPostScriptName', 'fontWeight', 'fontSize', 'lineHeightPx', 'textAlignHorizontal', 'textAlignVertical', 'textAutoResize']) {
    if (s[k] !== undefined) out[k] = s[k];
  }
  if (s.letterSpacing) out.letterSpacing = s.letterSpacing;
  if (s.paragraphSpacing) out.paragraphSpacing = s.paragraphSpacing;
  if (s.paragraphIndent) out.paragraphIndent = s.paragraphIndent;
  if (s.textCase && s.textCase !== 'ORIGINAL') out.textCase = s.textCase;
  if (s.textDecoration && s.textDecoration !== 'NONE') out.textDecoration = s.textDecoration;
  if (s.italic) out.italic = true;
  if (s.lineHeightUnit && s.lineHeightUnit !== 'PIXELS') {
    out.lineHeightUnit = s.lineHeightUnit;
    if (s.lineHeightPercentFontSize !== undefined) out.lineHeightPercentFontSize = s.lineHeightPercentFontSize;
  }
  return out;
}

const stripPropId = (k) => k.replace(/#\d+:\d+$/, '');

function addInstance(out, node, ctx) {
  if (!node.componentId) return;
  out.componentId = node.componentId;
  const comp = ctx.components[node.componentId];
  if (comp?.name) out.componentName = comp.name;
  const set = comp?.componentSetId ? ctx.componentSets[comp.componentSetId] : undefined;
  if (set?.name) out.componentSetName = set.name;
  const props = node.componentProperties;
  if (props && typeof props === 'object' && Object.keys(props).length) {
    out.componentProperties = Object.fromEntries(Object.entries(props).map(([k, v]) => [stripPropId(k), v?.value ?? v]));
  }
  if (Array.isArray(node.overrides) && node.overrides.length) out.overrides = node.overrides;
}

function addStyleNames(out, node, ctx) {
  if (!node.styles || typeof node.styles !== 'object') return;
  const names = {};
  for (const [kind, id] of Object.entries(node.styles)) {
    const name = ctx.styles[id]?.name;
    if (name) names[kind] = name;
  }
  if (Object.keys(names).length) out.styleNames = names;
}

function addBoundVariables(out, node, ctx) {
  if (!node.boundVariables || typeof node.boundVariables !== 'object') return;
  const bv = {};
  for (const [prop, val] of Object.entries(node.boundVariables)) {
    if (Array.isArray(val)) {
      const names = val.map((v) => tokenName(v, ctx) ?? null);
      if (names.some((n) => n !== null)) bv[prop] = names;
    } else {
      const tok = tokenName(val, ctx);
      if (tok) bv[prop] = tok;
    }
  }
  if (Object.keys(bv).length) out.boundVariables = bv;
}

// Alias -> token name (plugin adds `name`; falls back to the variables map, then to `unresolved:<id>`).
function tokenName(alias, ctx) {
  if (!alias || typeof alias !== 'object' || alias.type !== 'VARIABLE_ALIAS') return undefined;
  const v = ctx.variables[alias.id];
  const resolved = v && !v.unresolved ? v : undefined;
  const name = alias.name ?? resolved?.name ?? `unresolved:${alias.id}`;
  if (resolved && !ctx.usedTokens.has(name)) {
    ctx.usedTokens.set(name, { collection: resolved.collection, type: resolved.type, codeSyntax: resolved.codeSyntax, valuesByMode: resolved.valuesByMode });
  }
  return name;
}

// Figma color {r,g,b,a} in 0..1 -> #RRGGBB, or #RRGGBBAA when not fully opaque (paint opacity folded in).
function hexColor(c, opacity = 1) {
  if (!c || typeof c !== 'object') return undefined;
  const h = (v) => Math.round(Math.min(1, Math.max(0, v ?? 0)) * 255).toString(16).padStart(2, '0').toUpperCase();
  const a = (c.a ?? 1) * (opacity ?? 1);
  return '#' + h(c.r) + h(c.g) + h(c.b) + (a >= 1 ? '' : h(a));
}

// Hoist style objects used by 2+ nodes into globalVars.styles (fill_1, stroke_1, effect_1, text_1).
// Single-use values stay inline.
function dedupeStyles(root, store) {
  const each = (fn) => {
    const walk = (n) => {
      for (const f of Object.keys(STYLE_FIELDS)) if (n[f] !== undefined && n[f] !== null) fn(f, n);
      if (Array.isArray(n.children)) n.children.forEach(walk);
    };
    walk(root);
  };
  const counts = new Map();
  each((f, n) => {
    const k = f + '|' + JSON.stringify(n[f]);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  });
  const keyOf = new Map();
  const perPrefix = {};
  each((f, n) => {
    const json = JSON.stringify(n[f]);
    const k = f + '|' + json;
    if ((counts.get(k) ?? 0) < 2) return;
    if (!keyOf.has(k)) {
      const prefix = STYLE_FIELDS[f];
      perPrefix[prefix] = (perPrefix[prefix] ?? 0) + 1;
      const key = `${prefix}_${perPrefix[prefix]}`;
      keyOf.set(k, key);
      store[key] = JSON.parse(json);
    }
    n[f] = keyOf.get(k);
  });
}

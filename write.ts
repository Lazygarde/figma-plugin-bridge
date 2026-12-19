// Write commands: build node trees from a spec, batch, update/delete/clone/reparent/group, pages, fonts,
// selection, SVG/image import, exec. Compiled together with code.ts into one code.js (tsconfig "outFile").
// Shares code.ts globals (commands, Args, CommandResult, ensurePageLoaded, numArg...).
// Every top-level helper here is prefixed `wr` to avoid clashes with ds.ts.

type WrSpec = Record<string, unknown>;
interface WrErr {
  ref: string;
  error: string;
}
interface WrCtx {
  refs: Map<string, string>;
  vars: Map<string, Variable | null>;
  fonts: Set<string>;
  created: number;
  errors: WrErr[];
}

/** Keys of a spec that are handled explicitly; any other key that exists on the node is passed through. */
const wrHandled = new Set([
  'type', 'name', 'ref', 'children', 'layout', 'componentId', 'componentKey', 'properties', 'svg',
  'characters', 'fontFamily', 'fontStyle', 'fill', 'fills', 'stroke', 'strokes', 'fillStyle', 'strokeStyle',
  'textStyle', 'effectStyle', 'effects', 'boundVariables', 'lineHeight', 'letterSpacing', 'width', 'height',
  'id', 'parent', 'removed', 'x', 'y', 'padding', 'constraints', 'layoutSizingHorizontal', 'layoutSizingVertical',
  'layoutPositioning', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'fontSize',
]);

let wrBatchDepth = 0;

function wrIsRoot(n: BaseNode): boolean {
  const t: string = n.type;
  return t === 'PAGE' || t === 'DOCUMENT';
}

/** First descendant (or self) with pluginData "ref" === name. Walks children, no find API. */
function wrFindRef(n: BaseNode, name: string): BaseNode | null {
  if (n.getPluginData('ref') === name) return n;
  if (!('children' in n)) return null;
  for (const c of n.children) {
    const hit = wrFindRef(c, name);
    if (hit) return hit;
  }
  return null;
}

function wrNewCtx(): WrCtx {
  return { refs: new Map(), vars: new Map(), fonts: new Set(), created: 0, errors: [] };
}

function wrNum(v: unknown): number | undefined {
  return typeof v === 'number' && isFinite(v) ? v : undefined;
}
function wrStr(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}
function wrObj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}
function wrStrArr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}
function wrMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Wraps a write command: one figma.commitUndo() per agent step (not per batch op). */
function wrWrite(fn: (args: Args | undefined) => Promise<CommandResult>): (args: Args | undefined) => Promise<CommandResult> {
  return async (args) => {
    try {
      return await fn(args);
    } finally {
      if (wrBatchDepth === 0) figma.commitUndo();
    }
  };
}

// ---------- colors, paints, effects ----------

function wrHexToRgba(hex: string): RGBA {
  let h = hex.replace(/^#/, '');
  if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(h)) throw new Error(`Bad color: ${hex}`);
  const p = (i: number) => parseInt(h.slice(i, i + 2), 16) / 255;
  return { r: p(0), g: p(2), b: p(4), a: h.length === 8 ? p(6) : 1 };
}

function wrColor(v: unknown): RGBA {
  if (typeof v === 'string') return wrHexToRgba(v);
  const o = wrObj(v);
  if (o && typeof o.r === 'number' && typeof o.g === 'number' && typeof o.b === 'number') {
    return { r: o.r, g: o.g, b: o.b, a: typeof o.a === 'number' ? o.a : 1 };
  }
  throw new Error(`Bad color: ${JSON.stringify(v)}`);
}

/** Variable by id ("VariableID:...") or by name (e.g. "color/brand/primary"). Cached per build. */
async function wrVariable(ref: string, ctx: WrCtx): Promise<Variable> {
  if (!ctx.vars.has(ref)) {
    let v: Variable | null;
    if (ref.startsWith('VariableID:')) {
      v = await figma.variables.getVariableByIdAsync(ref);
    } else {
      const all = await figma.variables.getLocalVariablesAsync();
      v = all.find((x) => x.name === ref) ?? null;
    }
    ctx.vars.set(ref, v);
  }
  const found = ctx.vars.get(ref);
  if (!found) throw new Error(`Variable not found: ${ref}`);
  return found;
}

/** Paint from "#hex", null, or { type, color, opacity, variable, stops, angle }. */
async function wrPaint(input: unknown, ctx: WrCtx): Promise<Paint> {
  const o = typeof input === 'string' ? { type: 'SOLID', color: input } : wrObj(input);
  if (!o) throw new Error('Bad paint');
  const type = wrStr(o.type) ?? 'SOLID';
  const visible = o.visible !== false;
  const opacity = wrNum(o.opacity);

  if (type === 'SOLID') {
    const c = o.color === undefined ? { r: 0, g: 0, b: 0, a: 1 } : wrColor(o.color);
    let paint: SolidPaint = { type: 'SOLID', color: { r: c.r, g: c.g, b: c.b }, opacity: (opacity ?? 1) * c.a, visible };
    if (typeof o.variable === 'string') {
      paint = figma.variables.setBoundVariableForPaint(paint, 'color', await wrVariable(o.variable, ctx));
    }
    return paint;
  }

  if (type === 'GRADIENT_LINEAR' || type === 'GRADIENT_RADIAL') {
    const stops = Array.isArray(o.stops) ? o.stops : [];
    if (stops.length < 2) throw new Error('gradient needs at least 2 stops');
    const gradientStops: ColorStop[] = stops.map((s) => {
      const so = wrObj(s) ?? {};
      return { position: wrNum(so.pos) ?? 0, color: wrColor(so.color) };
    });
    let gradientTransform: Transform;
    if (type === 'GRADIENT_LINEAR') {
      const rad = ((wrNum(o.angle) ?? 90) * Math.PI) / 180;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      gradientTransform = [
        [c, s, 0.5 - 0.5 * c - 0.5 * s],
        [-s, c, 0.5 + 0.5 * s - 0.5 * c],
      ];
    } else {
      gradientTransform = [
        [0.5, 0, 0.5],
        [0, 0.5, 0.5],
      ];
    }
    return {
      type: type as 'GRADIENT_LINEAR' | 'GRADIENT_RADIAL',
      gradientStops,
      gradientTransform,
      opacity: opacity ?? 1,
      visible,
    };
  }

  throw new Error(`Unsupported paint type: ${type} (use import_image for images)`);
}

async function wrPaints(input: unknown, ctx: WrCtx): Promise<Paint[]> {
  if (input === null) return [];
  if (Array.isArray(input)) {
    const out: Paint[] = [];
    for (const p of input) out.push(await wrPaint(p, ctx));
    return out;
  }
  return [await wrPaint(input, ctx)];
}

function wrEffect(input: unknown): Effect {
  const o = wrObj(input);
  if (!o) throw new Error('Bad effect');
  const type = wrStr(o.type);
  const visible = o.visible !== false;
  if (type === 'DROP_SHADOW' || type === 'INNER_SHADOW') {
    const off = wrObj(o.offset) ?? {};
    return {
      type,
      color: wrColor(o.color ?? '#00000040'),
      offset: { x: wrNum(off.x) ?? 0, y: wrNum(off.y) ?? 0 },
      radius: wrNum(o.radius) ?? 0,
      spread: wrNum(o.spread) ?? 0,
      visible,
      blendMode: 'NORMAL',
    } as Effect;
  }
  if (type === 'LAYER_BLUR' || type === 'BACKGROUND_BLUR') {
    return { type, radius: wrNum(o.radius) ?? 0, visible } as Effect;
  }
  throw new Error(`Unsupported effect: ${type}`);
}

// ---------- fonts, text ----------

async function wrLoadFont(family: string, style: string, ctx: WrCtx): Promise<FontName> {
  const font = { family, style };
  const key = `${family}|${style}`;
  if (!ctx.fonts.has(key)) {
    await figma.loadFontAsync(font);
    ctx.fonts.add(key);
  }
  return font;
}

function wrLineHeight(v: unknown): LineHeight {
  if (v === 'AUTO') return { unit: 'AUTO' };
  if (typeof v === 'string' && v.endsWith('%')) return { value: parseFloat(v), unit: 'PERCENT' };
  if (typeof v === 'number') return { value: v, unit: 'PIXELS' };
  throw new Error(`Bad lineHeight: ${JSON.stringify(v)}`);
}

function wrLetterSpacing(v: unknown): LetterSpacing {
  if (typeof v === 'string' && v.endsWith('%')) return { value: parseFloat(v), unit: 'PERCENT' };
  if (typeof v === 'number') return { value: v, unit: 'PIXELS' };
  throw new Error(`Bad letterSpacing: ${JSON.stringify(v)}`);
}

// ---------- node lookup ----------

/** Node by id, or "@ref" (ctx refs, then pluginData "ref" on the pages). */
async function wrNodeById(ref: string, ctx?: WrCtx): Promise<BaseNode> {
  let id = ref;
  if (ref.startsWith('@')) {
    const name = ref.slice(1);
    const local = ctx ? ctx.refs.get(name) : undefined;
    if (local) {
      id = local;
    } else {
      const pages = [figma.currentPage, ...figma.root.children.filter((p) => p !== figma.currentPage)];
      for (const page of pages) {
        await page.loadAsync();
        const hit = wrFindRef(page, name);
        if (hit) return hit;
      }
      throw new Error(`Ref not found: ${ref}`);
    }
  }
  const node = await figma.getNodeByIdAsync(id);
  if (!node) throw new Error(`Node not found: ${id}`);
  await ensurePageLoaded(node);
  return node;
}

async function wrParentOf(id: unknown, ctx?: WrCtx): Promise<BaseNode & ChildrenMixin> {
  if (typeof id !== 'string' || !id) return figma.currentPage;
  const n = await wrNodeById(id, ctx);
  if (!('appendChild' in n)) throw new Error(`Node cannot have children: ${id}`);
  return n as BaseNode & ChildrenMixin;
}

/** Style id from a style name ("Brand/Primary", optional "name:" prefix) or a style id ("S:..."). */
async function wrStyleId(ref: string, kind: 'PAINT' | 'TEXT' | 'EFFECT'): Promise<string> {
  if (!ref.startsWith('S:')) {
    const name = ref.startsWith('name:') ? ref.slice(5) : ref;
    const list =
      kind === 'PAINT'
        ? await figma.getLocalPaintStylesAsync()
        : kind === 'TEXT'
          ? await figma.getLocalTextStylesAsync()
          : await figma.getLocalEffectStylesAsync();
    const hit = list.find((s) => s.name === name);
    if (!hit) throw new Error(`Style not found: ${name}`);
    return hit.id;
  }
  const st = await figma.getStyleByIdAsync(ref);
  if (!st) throw new Error(`Style not found: ${ref}`);
  return st.id;
}

// ---------- apply props (shared by build_tree and update) ----------

/** Instance properties: short names ("Label") resolve to "Label#12:3". */
function wrInstanceProps(inst: InstanceNode, props: Record<string, unknown>): void {
  const defs = Object.keys(inst.componentProperties);
  const out: Record<string, string | boolean> = {};
  for (const [k, v] of Object.entries(props)) {
    const key = defs.includes(k) ? k : defs.find((d) => d.split('#')[0] === k) ?? k;
    out[key] = v as string | boolean;
  }
  inst.setProperties(out);
}

/** Apply a spec (or update props) to a node that is already in the tree. */
async function wrApply(node: SceneNode, spec: WrSpec, ctx: WrCtx, isNew: boolean): Promise<void> {
  // Flat view: layout keys may be top-level or inside "layout".
  const p: WrSpec = { ...spec, ...(wrObj(spec.layout) ?? {}) };
  const rec = node as unknown as Record<string, unknown>;

  // 0) Name (update path; build_tree also sets it right after creation).
  if (!isNew && wrStr(spec.name)) node.name = wrStr(spec.name) as string;

  // 1) Instance overrides first, so a variant swap does not undo later props.
  if (node.type === 'INSTANCE' && wrObj(spec.properties)) {
    wrInstanceProps(node, wrObj(spec.properties) as Record<string, unknown>);
  }

  // 2) Text: font, then characters, then text props.
  if (node.type === 'TEXT') {
    const t = node as TextNode;
    const cur = typeof t.fontName === 'object' ? t.fontName : { family: 'Inter', style: 'Regular' };
    if (wrStr(p.fontFamily) || wrStr(p.fontStyle)) {
      const font = await wrLoadFont(wrStr(p.fontFamily) ?? cur.family, wrStr(p.fontStyle) ?? cur.style, ctx);
      t.fontName = font;
    } else if (typeof t.fontName === 'object') {
      await wrLoadFont(cur.family, cur.style, ctx);
    }
    if (typeof p.characters === 'string') t.characters = p.characters;
    if (p.fontSize !== undefined) t.fontSize = wrNum(p.fontSize) ?? t.fontSize;
    if (p.lineHeight !== undefined) t.lineHeight = wrLineHeight(p.lineHeight);
    if (p.letterSpacing !== undefined) t.letterSpacing = wrLetterSpacing(p.letterSpacing);
    if (p.textAutoResize !== undefined) t.textAutoResize = p.textAutoResize as TextNode['textAutoResize'];
  }

  // 3) Container layout (before sizing, so FILL/HUG can be applied after append).
  for (const k of ['layoutMode', 'layoutWrap', 'primaryAxisAlignItems', 'counterAxisAlignItems', 'primaryAxisSizingMode', 'counterAxisSizingMode', 'itemSpacing', 'counterAxisSpacing', 'itemReverseZIndex', 'strokesIncludedInLayout']) {
    if (p[k] !== undefined && k in rec) rec[k] = p[k];
  }
  if (p.padding !== undefined && 'paddingTop' in rec) {
    const pad = p.padding;
    let t = 0, r = 0, b = 0, l = 0;
    if (typeof pad === 'number') [t, r, b, l] = [pad, pad, pad, pad];
    else if (Array.isArray(pad) && pad.length === 2) [t, r, b, l] = [Number(pad[0]), Number(pad[1]), Number(pad[0]), Number(pad[1])];
    else if (Array.isArray(pad) && pad.length === 4) [t, r, b, l] = pad.map(Number);
    rec.paddingTop = t;
    rec.paddingRight = r;
    rec.paddingBottom = b;
    rec.paddingLeft = l;
  }
  for (const k of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) {
    if (p[k] !== undefined && k in rec) rec[k] = p[k];
  }

  // 4) Size and position.
  const w = wrNum(p.width);
  const h = wrNum(p.height);
  if (w !== undefined || h !== undefined) {
    const cur = node as unknown as { width: number; height: number };
    (node as LayoutMixin).resize(w ?? cur.width, h ?? cur.height);
  }
  if (wrNum(p.x) !== undefined) rec.x = p.x;
  if (wrNum(p.y) !== undefined) rec.y = p.y;

  // 5) Paints, radii, effects, misc direct props.
  if ('fills' in p || 'fill' in p) {
    const src = 'fills' in p ? p.fills : p.fill;
    (node as GeometryMixin).fills = await wrPaints(src, ctx);
  }
  if ('strokes' in p || 'stroke' in p) {
    const src = 'strokes' in p ? p.strokes : p.stroke;
    (node as GeometryMixin).strokes = await wrPaints(src, ctx);
  }
  if (p.effects !== undefined) {
    (node as BlendMixin).effects = Array.isArray(p.effects) ? p.effects.map(wrEffect) : [];
  }
  for (const k of ['strokeWeight', 'strokeAlign', 'cornerRadius', 'topLeftRadius', 'topRightRadius', 'bottomLeftRadius', 'bottomRightRadius', 'cornerSmoothing', 'opacity', 'visible', 'locked', 'rotation', 'clipsContent', 'blendMode', 'dashPattern', 'strokeCap', 'strokeJoin', 'textAlignHorizontal', 'textAlignVertical', 'textCase', 'textDecoration', 'textAutoResize']) {
    if (p[k] !== undefined && k in rec && k !== 'textAutoResize') rec[k] = p[k];
  }
  if (p.constraints !== undefined && 'constraints' in rec) rec.constraints = p.constraints;

  // Pass-through for any other Figma property the spec names (non-function, already on the node).
  for (const k of Object.keys(p)) {
    if (wrHandled.has(k) || !(k in rec) || typeof rec[k] === 'function') continue;
    try {
      rec[k] = p[k];
    } catch (e) {
      ctx.errors.push({ ref: node.name, error: `prop ${k}: ${wrMsg(e)}` });
    }
  }

  // 6) Styles (after raw fills, so a style wins).
  const styleKinds: [string, 'PAINT' | 'TEXT' | 'EFFECT', string][] = [
    ['fillStyle', 'PAINT', 'setFillStyleIdAsync'],
    ['strokeStyle', 'PAINT', 'setStrokeStyleIdAsync'],
    ['textStyle', 'TEXT', 'setTextStyleIdAsync'],
    ['effectStyle', 'EFFECT', 'setEffectStyleIdAsync'],
  ];
  for (const [key, kind, setter] of styleKinds) {
    const ref = wrStr(p[key]);
    if (!ref) continue;
    try {
      const id = await wrStyleId(ref, kind);
      const fn = (node as unknown as Record<string, unknown>)[setter];
      if (typeof fn !== 'function') throw new Error(`${node.type} cannot take ${key}`);
      await (fn as (id: string) => Promise<void>).call(node, id);
    } catch (e) {
      ctx.errors.push({ ref: node.name, error: `${key}: ${wrMsg(e)}` });
    }
  }

  // 7) Variable bindings for float props: { prop: variableNameOrId }.
  const bound = wrObj(p.boundVariables);
  if (bound) {
    for (const [field, ref] of Object.entries(bound)) {
      if (typeof ref !== 'string') continue;
      const v = await wrVariable(ref, ctx);
      const bind = Reflect.get(node, 'setBoundVariable') as (f: string, v: Variable | null) => void;
      bind.call(node, field, v);
    }
  }

  // 8) Ref marker.
  if (isNew && wrStr(spec.ref)) node.setPluginData('ref', wrStr(spec.ref) as string);

  // 9) Auto-layout child sizing: only valid after the node is inside an auto-layout parent.
  const childProps: [string, () => void][] = [
    ['layoutSizingHorizontal', () => { rec.layoutSizingHorizontal = p.layoutSizingHorizontal; }],
    ['layoutSizingVertical', () => { rec.layoutSizingVertical = p.layoutSizingVertical; }],
    ['layoutPositioning', () => { rec.layoutPositioning = p.layoutPositioning; }],
    ['minWidth', () => { rec.minWidth = p.minWidth; }],
    ['maxWidth', () => { rec.maxWidth = p.maxWidth; }],
    ['minHeight', () => { rec.minHeight = p.minHeight; }],
    ['maxHeight', () => { rec.maxHeight = p.maxHeight; }],
  ];
  for (const [key, fn] of childProps) {
    if (p[key] === undefined) continue;
    try {
      fn();
    } catch (e) {
      ctx.errors.push({ ref: node.name, error: `${key}: ${wrMsg(e)}` });
    }
  }
}

// ---------- create ----------

async function wrCreate(spec: WrSpec, ctx: WrCtx): Promise<SceneNode> {
  const type = wrStr(spec.type) ?? 'FRAME';
  switch (type) {
    case 'FRAME':
      return figma.createFrame();
    case 'COMPONENT':
      return figma.createComponent();
    case 'SECTION':
      return figma.createSection();
    case 'RECTANGLE':
    case 'IMAGE':
      return figma.createRectangle();
    case 'ELLIPSE':
      return figma.createEllipse();
    case 'LINE':
      return figma.createLine();
    case 'VECTOR': {
      const svg = wrStr(spec.svg);
      return svg ? figma.createNodeFromSvg(svg) : figma.createVector();
    }
    case 'TEXT':
      await wrLoadFont('Inter', 'Regular', ctx); // default font of a new text node
      return figma.createText();
    case 'INSTANCE': {
      let comp: BaseNode | null = null;
      if (wrStr(spec.componentId)) comp = await wrNodeById(wrStr(spec.componentId) as string, ctx);
      else if (wrStr(spec.componentKey)) comp = await figma.importComponentByKeyAsync(wrStr(spec.componentKey) as string);
      if (!comp) throw new Error('INSTANCE needs componentId or componentKey');
      const target =
        comp.type === 'COMPONENT_SET' && comp.defaultVariant ? comp.defaultVariant : comp;
      if (target.type !== 'COMPONENT') throw new Error(`componentId is not a component: ${comp.id}`);
      return target.createInstance();
    }
    default:
      throw new Error(`Unsupported node type: ${type}`);
  }
}

/** Build one spec under parent. Returns null (and records an error) when the node fails; siblings go on. */
async function wrBuild(spec: WrSpec, parent: BaseNode & ChildrenMixin, index: number | undefined, ctx: WrCtx): Promise<SceneNode | null> {
  const label = wrStr(spec.ref) ?? wrStr(spec.name) ?? '?';
  let node: SceneNode;
  try {
    node = await wrCreate(spec, ctx);
    if (index !== undefined) parent.insertChild(index, node);
    else parent.appendChild(node);
    ctx.created++;
    if (wrStr(spec.name)) node.name = wrStr(spec.name) as string;
    if (wrStr(spec.ref)) ctx.refs.set(wrStr(spec.ref) as string, node.id);
    await wrApply(node, spec, ctx, true);
  } catch (e) {
    ctx.errors.push({ ref: label, error: wrMsg(e) });
    if (node! && !node.removed) {
      node.remove();
      ctx.created--;
    }
    return null;
  }
  if (Array.isArray(spec.children) && 'children' in node && node.type !== 'INSTANCE') {
    for (const c of spec.children) {
      const cs = wrObj(c);
      if (cs) await wrBuild(cs, node as SceneNode & ChildrenMixin, undefined, ctx);
    }
  }
  return node;
}

async function wrCmdBuildTree(args: Args | undefined): Promise<CommandResult> {
  const specs: unknown[] = Array.isArray(args?.specs) ? args.specs : args?.spec ? [args.spec] : [];
  if (specs.length === 0) throw new Error('spec or specs[] is required');
  const ctx = wrNewCtx();
  const parent = await wrParentOf(args?.parentId, ctx);
  let index = wrNum(args?.index);
  const rootIds: string[] = [];
  for (const s of specs) {
    const spec = wrObj(s);
    if (!spec) {
      ctx.errors.push({ ref: '?', error: 'spec must be an object' });
      continue;
    }
    const node = await wrBuild(spec, parent, index, ctx);
    if (node) {
      rootIds.push(node.id);
      if (index !== undefined) index++;
    }
  }
  return {
    data: { rootIds, refs: Object.fromEntries(ctx.refs), created: ctx.created, errors: ctx.errors },
  };
}

// ---------- update / delete / clone / reparent / group ----------

async function wrCmdUpdate(args: Args | undefined): Promise<CommandResult> {
  const list: unknown[] = Array.isArray(args?.updates)
    ? args.updates
    : typeof args?.id === 'string'
      ? [{ id: args.id, props: args.props }]
      : [];
  if (list.length === 0) throw new Error('id + props, or updates[] of {id, props}, is required');
  const ctx = wrNewCtx();
  const updated: string[] = [];
  for (const u of list) {
    const o = wrObj(u);
    const id = wrStr(o?.id);
    if (!o || !id) {
      ctx.errors.push({ ref: '?', error: 'update needs an id' });
      continue;
    }
    try {
      const node = await wrNodeById(id);
      if (wrIsRoot(node)) throw new Error('cannot update a page or document');
      await wrApply(node as SceneNode, wrObj(o.props) ?? {}, ctx, false);
      updated.push(node.id);
    } catch (e) {
      ctx.errors.push({ ref: id, error: wrMsg(e) });
    }
  }
  return { data: { updated, errors: ctx.errors } };
}

async function wrCmdDelete(args: Args | undefined): Promise<CommandResult> {
  const ids = wrStrArr(args?.ids);
  if (ids.length === 0) throw new Error('ids (string[]) is required; explicit ids only');
  const deleted: string[] = [];
  const errors: WrErr[] = [];
  for (const id of ids) {
    try {
      const node = await wrNodeById(id);
      if (wrIsRoot(node)) throw new Error('refusing to delete a page or document');
      (node as SceneNode).remove();
      deleted.push(id);
    } catch (e) {
      errors.push({ ref: id, error: wrMsg(e) });
    }
  }
  return { data: { deleted, errors } };
}

/** Absolute x/y of a node (0,0 for pages). */
function wrAbsXY(n: BaseNode): [number, number] {
  if ('absoluteTransform' in n) return [n.absoluteTransform[0][2], n.absoluteTransform[1][2]];
  return [0, 0];
}

async function wrCmdClone(args: Args | undefined): Promise<CommandResult> {
  const id = wrStr(args?.id);
  if (!id) throw new Error('id is required');
  const node = (await wrNodeById(id)) as SceneNode;
  if (wrIsRoot(node)) throw new Error('cannot clone a page or document');
  const copy = node.clone();
  if (args?.parentId !== undefined) {
    const parent = await wrParentOf(args.parentId);
    parent.insertChild(wrNum(args.index) ?? parent.children.length, copy);
  }
  const x = wrNum(args?.x);
  const y = wrNum(args?.y);
  if (x !== undefined) copy.x = x;
  if (y !== undefined) copy.y = y;
  return { data: { id: copy.id, name: copy.name, parentId: copy.parent ? copy.parent.id : null } };
}

async function wrCmdReparent(args: Args | undefined): Promise<CommandResult> {
  const id = wrStr(args?.id);
  if (!id) throw new Error('id is required');
  const node = (await wrNodeById(id)) as SceneNode;
  if (wrIsRoot(node)) throw new Error('cannot reparent a page or document');
  const parent = await wrParentOf(args?.parentId);
  const [ax, ay] = wrAbsXY(node);
  const [px, py] = wrAbsXY(parent);
  parent.insertChild(wrNum(args?.index) ?? parent.children.length, node);
  // Keep the on-canvas position (translation only; rotated parents are not corrected).
  if ('x' in node && !(node.parent && 'layoutMode' in node.parent && node.parent.layoutMode !== 'NONE')) {
    node.x = ax - px;
    node.y = ay - py;
  }
  return { data: { id: node.id, parentId: parent.id } };
}

async function wrCmdGroup(args: Args | undefined): Promise<CommandResult> {
  const ids = wrStrArr(args?.ids);
  if (ids.length === 0) throw new Error('ids (string[]) is required');
  const nodes: SceneNode[] = [];
  for (const id of ids) nodes.push((await wrNodeById(id)) as SceneNode);
  const parent = nodes[0].parent as BaseNode & ChildrenMixin | null;
  if (!parent || !nodes.every((n) => n.parent === parent)) throw new Error('all nodes must share one parent');
  const group = figma.group(nodes, parent);
  const name = wrStr(args?.name);
  if (name) group.name = name;
  return { data: { id: group.id, name: group.name } };
}

async function wrCmdUngroup(args: Args | undefined): Promise<CommandResult> {
  const id = wrStr(args?.id);
  if (!id) throw new Error('id is required');
  const node = await wrNodeById(id);
  if (node.type !== 'GROUP') throw new Error('ungroup needs a GROUP node id');
  const children = figma.ungroup(node as GroupNode);
  return { data: { ids: children.map((c) => c.id) } };
}

// ---------- batch ----------

/** Replace "@ref" strings with ids from refs created earlier in the batch. */
function wrSubst(v: unknown, refs: Record<string, string>): unknown {
  if (typeof v === 'string' && v.startsWith('@') && refs[v.slice(1)]) return refs[v.slice(1)];
  if (Array.isArray(v)) return v.map((x) => wrSubst(x, refs));
  const o = wrObj(v);
  if (o) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = wrSubst(x, refs);
    return out;
  }
  return v;
}

async function wrCmdBatch(args: Args | undefined): Promise<CommandResult> {
  const ops: unknown[] = Array.isArray(args?.ops) ? args.ops : [];
  if (ops.length === 0) throw new Error('ops (array of {cmd, args}) is required');
  const stopOnError = args?.stopOnError !== false;
  const refs: Record<string, string> = {};
  const results: { index: number; cmd: string; ok: boolean; data?: unknown; error?: string }[] = [];
  wrBatchDepth++;
  try {
    for (let i = 0; i < ops.length; i++) {
      const op = wrObj(ops[i]);
      const cmd = wrStr(op?.cmd);
      if (!op || !cmd) {
        results.push({ index: i, cmd: '?', ok: false, error: 'op needs cmd' });
        if (stopOnError) break;
        continue;
      }
      if (cmd === 'batch') {
        results.push({ index: i, cmd, ok: false, error: 'nested batch is not allowed' });
        if (stopOnError) break;
        continue;
      }
      if (cmd === 'exec' && !uiSettings.allowExec) {
        results.push({ index: i, cmd, ok: false, error: 'exec is disabled in the plugin window' });
        if (stopOnError) break;
        continue;
      }
      const handler = commands[cmd];
      if (!handler) {
        results.push({ index: i, cmd, ok: false, error: `Unknown command: ${cmd}` });
        if (stopOnError) break;
        continue;
      }
      try {
        const res = await handler(wrSubst(wrObj(op.args) ?? {}, refs) as Args);
        const data = res.data as { refs?: Record<string, string> } | undefined;
        if (data && data.refs) Object.assign(refs, data.refs);
        results.push({ index: i, cmd, ok: true, data: res.data });
      } catch (e) {
        results.push({ index: i, cmd, ok: false, error: wrMsg(e) });
        if (stopOnError) break;
      }
    }
  } finally {
    wrBatchDepth--;
  }
  figma.commitUndo();
  return { data: { results, refs } };
}

// ---------- pages, selection ----------

async function wrCmdSetPage(args: Args | undefined): Promise<CommandResult> {
  const id = wrStr(args?.id);
  const name = wrStr(args?.name);
  const page = figma.root.children.find((p) => (id ? p.id === id : p.name === name));
  if (!page) throw new Error(`Page not found: ${id ?? name}`);
  await figma.setCurrentPageAsync(page);
  return { data: { id: page.id, name: page.name } };
}

async function wrCmdSelect(args: Args | undefined): Promise<CommandResult> {
  const ids = wrStrArr(args?.ids);
  const nodes: SceneNode[] = [];
  for (const id of ids) nodes.push((await wrNodeById(id)) as SceneNode);
  if (nodes.length > 0) {
    let top: BaseNode = nodes[0];
    while (top.parent && top.type !== 'PAGE') top = top.parent;
    if (top.type === 'PAGE' && top !== figma.currentPage) await figma.setCurrentPageAsync(top);
  }
  figma.currentPage.selection = nodes;
  if (nodes.length > 0) figma.viewport.scrollAndZoomIntoView(nodes);
  return { data: { selection: nodes.map((n) => n.id) } };
}

// ---------- fonts, images, svg ----------

function wrBase64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/^data:[^,]*,/, '').replace(/[\s=]/g, '');
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buf = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = chars.indexOf(clean[i]);
    if (v < 0) throw new Error('Bad base64 input');
    buf = ((buf << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buf >> bits) & 0xff;
    }
  }
  return out.subarray(0, o);
}

async function wrCmdImportImage(args: Args | undefined): Promise<CommandResult> {
  const b64 = wrStr(args?.base64);
  if (!b64) throw new Error('base64 is required');
  const parent = await wrParentOf(args?.parentId);
  const image = figma.createImage(wrBase64ToBytes(b64));
  const size = await image.getSizeAsync();
  const rect = figma.createRectangle();
  parent.appendChild(rect);
  rect.resize(wrNum(args?.width) ?? size.width, wrNum(args?.height) ?? size.height);
  const scaleMode = wrStr(args?.scaleMode) ?? 'FILL';
  rect.fills = [{ type: 'IMAGE', scaleMode, imageHash: image.hash, visible: true, opacity: 1 } as ImagePaint];
  if (wrStr(args?.name)) rect.name = wrStr(args?.name) as string;
  const x = wrNum(args?.x);
  const y = wrNum(args?.y);
  if (x !== undefined) rect.x = x;
  if (y !== undefined) rect.y = y;
  return { data: { id: rect.id, hash: image.hash, width: size.width, height: size.height } };
}

async function wrCmdImportSvg(args: Args | undefined): Promise<CommandResult> {
  const svg = wrStr(args?.svg);
  if (!svg) throw new Error('svg is required');
  const parent = await wrParentOf(args?.parentId);
  const node = figma.createNodeFromSvg(svg);
  parent.appendChild(node);
  if (wrStr(args?.name)) node.name = wrStr(args?.name) as string;
  const w = wrNum(args?.width);
  const h = wrNum(args?.height);
  if (w !== undefined || h !== undefined) node.resize(w ?? node.width, h ?? node.height);
  const x = wrNum(args?.x);
  const y = wrNum(args?.y);
  if (x !== undefined) node.x = x;
  if (y !== undefined) node.y = y;
  return { data: { id: node.id, name: node.name } };
}

// ---------- commands ----------

Object.assign(commands, {
  build_tree: wrWrite(wrCmdBuildTree),
  create: wrWrite(wrCmdBuildTree),

  update: wrWrite(wrCmdUpdate),
  delete: wrWrite(wrCmdDelete),
  clone: wrWrite(wrCmdClone),
  reparent: wrWrite(wrCmdReparent),
  group: wrWrite(wrCmdGroup),
  ungroup: wrWrite(wrCmdUngroup),
  batch: wrWrite(wrCmdBatch),

  async create_page(args: Args | undefined): Promise<CommandResult> {
    return wrWrite(async () => {
      const page = figma.createPage();
      const name = wrStr(args?.name);
      if (name) page.name = name;
      return { data: { id: page.id, name: page.name } };
    })(args);
  },
  set_page: wrWrite(wrCmdSetPage),
  select: wrWrite(wrCmdSelect),

  async list_fonts(args: Args | undefined): Promise<CommandResult> {
    const fonts = await figma.listAvailableFontsAsync();
    const q = wrStr(args?.query)?.toLowerCase();
    const byFamily = new Map<string, string[]>();
    for (const f of fonts) {
      const { family, style } = f.fontName;
      if (q && !family.toLowerCase().includes(q) && !style.toLowerCase().includes(q)) continue;
      byFamily.set(family, [...(byFamily.get(family) ?? []), style]);
    }
    const out = [...byFamily.entries()].slice(0, 300).map(([family, styles]) => ({ family, styles }));
    return { data: { total: fonts.length, families: out } };
  },

  async load_fonts(args: Args | undefined): Promise<CommandResult> {
    const loaded: { family: string; style: string }[] = [];
    const failed: { family: string; style: string; error: string }[] = [];
    const list: unknown[] = Array.isArray(args?.fonts) ? args.fonts : [];
    for (const f of list) {
      const o = wrObj(f) ?? {};
      const family = wrStr(o.family) ?? '';
      const style = wrStr(o.style) ?? 'Regular';
      try {
        await figma.loadFontAsync({ family, style });
        loaded.push({ family, style });
      } catch (e) {
        failed.push({ family, style, error: wrMsg(e) });
      }
    }
    return { data: { loaded, failed } };
  },

  import_svg: wrWrite(wrCmdImportSvg),
  import_image: wrWrite(wrCmdImportImage),

  /** Escape hatch. Runs code with `figma` and `args` in scope; gated on the MCP side. */
  async exec(args: Args | undefined): Promise<CommandResult> {
    return wrWrite(async () => {
      const code = wrStr(args?.code);
      if (!code) throw new Error('code is required');
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
        ...params: string[]
      ) => (...a: unknown[]) => Promise<unknown>;
      const fn = new AsyncFunction('figma', 'args', code);
      const value = await fn(figma, args?.args ?? null);
      let data: unknown;
      try {
        data = JSON.parse(JSON.stringify(value ?? null));
      } catch (_e) {
        data = String(value);
      }
      return { data };
    })(args);
  },
});

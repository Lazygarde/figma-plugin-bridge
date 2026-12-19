// Design-system write commands: styles, variables, token binding, components/variants/instances,
// annotations, reference overlay. Compiled together with code.ts into one code.js.
// Every top-level helper here is prefixed `ds` because all files share one global scope.
// Writes never default to the selection: they need an explicit id (or a page/parent id).

type dsRec = Record<string, unknown>;
type dsBox = BaseNode & ChildrenMixin & LayoutMixin;
type dsBindable = { setBoundVariable(field: string, variable: Variable | null): void };

function dsIsRec(v: unknown): v is dsRec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function dsStr(args: Args | undefined, key: string): string | undefined {
  const v = args ? args[key] : undefined;
  return typeof v === 'string' ? v : undefined;
}

function dsReqStr(args: Args | undefined, key: string): string {
  const v = dsStr(args, key);
  if (v === undefined || v === '') throw new Error(`${key} (string) is required`);
  return v;
}

function dsNum(args: Args | undefined, key: string): number | undefined {
  const v = args ? args[key] : undefined;
  return typeof v === 'number' && isFinite(v) ? v : undefined;
}

function dsStrList(args: Args | undefined, key: string): string[] | undefined {
  const v = args ? args[key] : undefined;
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new Error(`${key} must be a string array`);
  return v as string[];
}

function dsArrReq(args: Args | undefined, key: string): unknown[] {
  const v = args ? args[key] : undefined;
  if (!Array.isArray(v) || v.length === 0) throw new Error(`${key} (non-empty array) is required`);
  return v;
}

/** "#RRGGBB" / "#RRGGBBAA" or {r,g,b,a} with 0..1 channels -> RGBA. */
function dsRgba(v: unknown): RGBA {
  if (typeof v === 'string') {
    const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(v);
    if (!m) throw new Error(`Bad color "${v}" (use #RRGGBB or #RRGGBBAA)`);
    const h = m[1];
    const ch = (i: number) => parseInt(h.slice(i, i + 2), 16) / 255;
    return { r: ch(0), g: ch(2), b: ch(4), a: m[2] ? parseInt(m[2], 16) / 255 : 1 };
  }
  if (dsIsRec(v) && typeof v.r === 'number' && typeof v.g === 'number' && typeof v.b === 'number') {
    return { r: v.r, g: v.g, b: v.b, a: typeof v.a === 'number' ? v.a : 1 };
  }
  throw new Error('Color must be "#RRGGBB[AA]" or {r,g,b,a} (0..1)');
}

/** Convert every `color` field inside a plain JSON value (effects, gradient stops) to RGBA. */
function dsNormColors(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dsNormColors);
  if (!dsIsRec(v)) return v;
  const out: dsRec = {};
  for (const [k, x] of Object.entries(v)) {
    out[k] = k === 'color' && (typeof x === 'string' || dsIsRec(x)) ? dsRgba(x) : dsNormColors(x);
  }
  return out;
}

/** A paint input: color shorthand, SOLID object with hex/rgba, or a raw gradient/image paint. */
function dsPaintFrom(v: unknown): Paint {
  if (typeof v === 'string' || (dsIsRec(v) && 'r' in v)) {
    const c = dsRgba(v);
    return { type: 'SOLID', color: { r: c.r, g: c.g, b: c.b }, opacity: c.a };
  }
  if (dsIsRec(v) && v.type === 'SOLID') {
    const c = dsRgba(v.color);
    const op = typeof v.opacity === 'number' ? v.opacity : 1;
    return { type: 'SOLID', color: { r: c.r, g: c.g, b: c.b }, opacity: c.a * op, visible: v.visible !== false };
  }
  if (dsIsRec(v) && typeof v.type === 'string') return dsNormColors(v) as Paint;
  throw new Error('Paint must be a color ("#RRGGBB[AA]", {r,g,b,a}) or a paint object');
}

function dsUnitValue(v: unknown, allowAuto: boolean): LineHeight {
  if (allowAuto && v === 'AUTO') return { unit: 'AUTO' };
  if (typeof v === 'number') return { unit: 'PIXELS', value: v };
  if (dsIsRec(v) && typeof v.value === 'number' && (v.unit === 'PIXELS' || v.unit === 'PERCENT')) {
    return { unit: v.unit, value: v.value };
  }
  throw new Error(allowAuto ? 'lineHeight: number (px), "AUTO" or {value, unit}' : 'letterSpacing: number (px) or {value, unit}');
}

/** Node by id with page loading. Writes always need an explicit id. */
async function dsNodeById(id: string): Promise<BaseNode> {
  const node = await figma.getNodeByIdAsync(id);
  if (!node) throw new Error(`Node not found: ${id}`);
  await ensurePageLoaded(node);
  return node;
}

/** Variable by VariableID or by (first) local variable name. */
async function dsVarRef(ref: string, all: Variable[]): Promise<Variable> {
  const byId = await figma.variables.getVariableByIdAsync(ref).catch(() => null);
  if (byId) return byId;
  const hit = all.find((v) => v.name === ref);
  if (!hit) throw new Error(`Variable not found: ${ref}`);
  return hit;
}

/** Load every font used by a text node so its characters can be changed. */
async function dsLoadTextFonts(node: TextNode): Promise<void> {
  if (node.fontName !== figma.mixed) {
    await figma.loadFontAsync(node.fontName);
    return;
  }
  for (const f of node.getRangeAllFontNames(0, node.characters.length)) await figma.loadFontAsync(f);
}

/** Base name of a component property key ("Label#1:2" -> "Label"); accept base or full keys. */
function dsPropMap(known: string[], raw: unknown): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  if (raw === undefined) return out;
  if (!dsIsRec(raw)) throw new Error('properties must be an object {name: value}');
  for (const [k, v] of Object.entries(raw)) {
    const full = known.find((x) => x === k || x.split('#')[0] === k);
    if (!full) throw new Error(`Unknown component property "${k}". Known: ${known.join(', ') || 'none'}`);
    if (typeof v !== 'string' && typeof v !== 'boolean') throw new Error(`Property "${k}" must be string or boolean`);
    out[full] = v;
  }
  return out;
}

/** Name path from `from` (exclusive) down to `to`, or null if `to` is not inside `from`. */
function dsNamePath(from: BaseNode, to: BaseNode): string[] | null {
  const parts: string[] = [];
  let cur: BaseNode | null = to;
  while (cur && cur.id !== from.id) {
    parts.unshift(cur.name);
    cur = cur.parent;
  }
  return cur ? parts : null;
}

function dsFindByPath(root: BaseNode, path: string[]): BaseNode | null {
  let cur: BaseNode = root;
  for (const name of path) {
    if (!('children' in cur)) return null;
    const next: BaseNode | undefined = cur.children.find((c) => c.name === name);
    if (!next) return null;
    cur = next;
  }
  return cur;
}

function dsBase64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const out: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const ch of clean) {
    if (ch === '=') break;
    const v = alphabet.indexOf(ch);
    if (v < 0) throw new Error('base64 contains an invalid character');
    buf = ((buf << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 255);
    }
  }
  return new Uint8Array(out);
}

const dsOverlayName = 'ref:overlay';
const dsOverlayGap = 40;

Object.assign(commands, {
  // ---------- styles ----------

  /** Create or update a local paint style by name. */
  async upsert_paint_style(args: Args | undefined): Promise<CommandResult> {
    const name = dsReqStr(args, 'name');
    const raw = args && args.paints !== undefined ? args.paints : args ? args.color : undefined;
    if (raw === undefined) throw new Error('color or paints is required');
    const paints = (Array.isArray(raw) ? raw : [raw]).map(dsPaintFrom);
    const styles = await figma.getLocalPaintStylesAsync();
    let style = styles.find((s) => s.name === name);
    const created = !style;
    if (!style) {
      style = figma.createPaintStyle();
      style.name = name;
    }
    style.paints = paints;
    const desc = dsStr(args, 'description');
    if (desc !== undefined) style.description = desc;
    figma.commitUndo();
    return { data: { id: style.id, name, created } };
  },

  /** Create or update a local text style by name. Loads the font first. */
  async upsert_text_style(args: Args | undefined): Promise<CommandResult> {
    const name = dsReqStr(args, 'name');
    const fontName: FontName = { family: dsReqStr(args, 'fontFamily'), style: dsStr(args, 'fontStyle') ?? 'Regular' };
    const size = dsNum(args, 'fontSize');
    if (size === undefined) throw new Error('fontSize (number) is required');
    await figma.loadFontAsync(fontName);
    const styles = await figma.getLocalTextStylesAsync();
    let style = styles.find((s) => s.name === name);
    const created = !style;
    if (!style) {
      style = figma.createTextStyle();
      style.name = name;
    }
    style.fontName = fontName;
    style.fontSize = size;
    if (args && args.lineHeight !== undefined) style.lineHeight = dsUnitValue(args.lineHeight, true) as LineHeight;
    if (args && args.letterSpacing !== undefined) {
      style.letterSpacing = dsUnitValue(args.letterSpacing, false) as unknown as LetterSpacing;
    }
    const desc = dsStr(args, 'description');
    if (desc !== undefined) style.description = desc;
    figma.commitUndo();
    return { data: { id: style.id, name, created } };
  },

  /** Create or update a local effect style (shadows, blurs) by name. Colors accept hex or {r,g,b,a}. */
  async upsert_effect_style(args: Args | undefined): Promise<CommandResult> {
    const name = dsReqStr(args, 'name');
    const effects = dsArrReq(args, 'effects').map(wrEffect); // shared with build_tree (write.ts)
    const styles = await figma.getLocalEffectStylesAsync();
    let style = styles.find((s) => s.name === name);
    const created = !style;
    if (!style) {
      style = figma.createEffectStyle();
      style.name = name;
    }
    style.effects = effects;
    const desc = dsStr(args, 'description');
    if (desc !== undefined) style.description = desc;
    figma.commitUndo();
    return { data: { id: style.id, name, created } };
  },

  // ---------- variables ----------

  /** Create or update a variable collection by name; adds missing modes. Returns mode name -> modeId. */
  async upsert_variable_collection(args: Args | undefined): Promise<CommandResult> {
    const name = dsReqStr(args, 'name');
    const wanted = dsStrList(args, 'modes') ?? [];
    const cols = await figma.variables.getLocalVariableCollectionsAsync();
    let col = cols.find((c) => c.name === name);
    const created = !col;
    if (!col) col = figma.variables.createVariableCollection(name);
    const modeErrors: { mode: string; error: string }[] = [];
    for (const [i, modeName] of wanted.entries()) {
      if (col.modes.some((m) => m.name === modeName)) continue;
      try {
        if (i === 0 && created) col.renameMode(col.modes[0].modeId, modeName);
        else col.addMode(modeName);
      } catch (e) {
        // e.g. the Starter plan allows 1 mode per collection.
        modeErrors.push({ mode: modeName, error: e instanceof Error ? e.message : String(e) });
      }
    }
    const modes = Object.fromEntries(col.modes.map((m) => [m.name, m.modeId]));
    figma.commitUndo();
    return { data: { id: col.id, name, created, modes, modeErrors } };
  },

  /**
   * Batch create-or-update variables by name in one collection (name or id).
   * values: {modeName: value} per mode, or one value for all modes. Alias: {alias: "name or VariableID"}.
   */
  async upsert_variables(args: Args | undefined): Promise<CommandResult> {
    const ref = dsReqStr(args, 'collection');
    const cols = await figma.variables.getLocalVariableCollectionsAsync();
    const col = cols.find((c) => c.id === ref || c.name === ref);
    if (!col) throw new Error(`Collection not found: ${ref}. Create it with upsert_variable_collection first.`);
    const specs = dsArrReq(args, 'variables');
    const all = await figma.variables.getLocalVariablesAsync();
    const inCol = all.filter((v) => v.variableCollectionId === col.id);
    const created: string[] = [];
    const updated: string[] = [];
    const pending: { v: Variable; raw: dsRec; type: VariableResolvedDataType }[] = [];
    for (const raw of specs) {
      if (!dsIsRec(raw)) throw new Error('each variable must be an object');
      const vname = raw.name;
      const type = raw.type;
      if (typeof vname !== 'string' || vname === '') throw new Error('variable.name is required');
      if (type !== 'COLOR' && type !== 'FLOAT' && type !== 'STRING' && type !== 'BOOLEAN') {
        throw new Error(`${vname}: type must be COLOR, FLOAT, STRING or BOOLEAN`);
      }
      let v = inCol.find((x) => x.name === vname);
      if (v && v.resolvedType !== type) throw new Error(`${vname}: existing type ${v.resolvedType} differs from ${type}`);
      if (v) {
        updated.push(vname);
      } else {
        v = figma.variables.createVariable(vname, col, type);
        inCol.push(v);
        created.push(vname);
      }
      pending.push({ v, raw, type });
    }
    // Second pass: values, so aliases can point at variables created in this batch.
    const everything = await figma.variables.getLocalVariablesAsync();
    const modeByName = new Map(col.modes.map((m) => [m.name, m.modeId] as [string, string]));
    const errors: { name: string; error: string }[] = [];
    for (const { v, raw, type } of pending) {
      const vals = raw.values;
      const keys = dsIsRec(vals) && typeof vals.alias !== 'string' ? Object.keys(vals) : [];
      // A per-mode map has keys that are mode names; a color object {r,g,b,a} is a single value.
      const perMode = keys.length > 0 && !(type === 'COLOR' && 'r' in (vals as dsRec)) && keys.some((k) => modeByName.has(k));
      const targets: [string, unknown][] = perMode
        ? keys.filter((k) => modeByName.has(k)).map((k) => [modeByName.get(k) as string, (vals as dsRec)[k]])
        : col.modes.map((m) => [m.modeId, vals]);
      if (perMode) {
        const unknown = keys.filter((k) => !modeByName.has(k));
        if (unknown.length) errors.push({ name: v.name, error: `unknown modes skipped: ${unknown.join(', ')}` });
      }
      try {
        for (const [modeId, rawVal] of targets) v.setValueForMode(modeId, dsVarValue(rawVal, type, everything));
      } catch (e) {
        errors.push({ name: v.name, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
      const cs = raw.codeSyntax;
      if (dsIsRec(cs)) {
        for (const platform of ['WEB', 'ANDROID', 'iOS'] as const) {
          const val = cs[platform];
          if (typeof val === 'string') v.setVariableCodeSyntax(platform, val);
        }
      }
      if (Array.isArray(raw.scopes)) v.scopes = raw.scopes as VariableScope[];
      if (typeof raw.description === 'string') v.description = raw.description;
    }
    figma.commitUndo();
    return { data: { collection: col.id, created, updated, errors } };
  },

  // ---------- token binding ----------

  /**
   * Bind tokens to node fields. Each binding is one of:
   *  {id, property, variable}           node field (e.g. itemSpacing, cornerRadius, opacity)
   *  {id, property: "fills[0]", variable} solid paint color (or "strokes[i]")
   *  {id, fillStyle|strokeStyle|textStyle|effectStyle: "Style name"}
   */
  async bind_tokens(args: Args | undefined): Promise<CommandResult> {
    const list = dsArrReq(args, 'bindings');
    const all = await figma.variables.getLocalVariablesAsync();
    const paintStyles = await figma.getLocalPaintStylesAsync();
    const textStyles = await figma.getLocalTextStylesAsync();
    const effectStyles = await figma.getLocalEffectStylesAsync();
    let bound = 0;
    const errors: string[] = [];
    for (const [i, raw] of list.entries()) {
      try {
        if (!dsIsRec(raw) || typeof raw.id !== 'string') throw new Error('id is required');
        const node = await dsNodeById(raw.id);
        const styleSpec: { key: string; method: string; list: BaseStyle[] }[] = [
          { key: 'fillStyle', method: 'setFillStyleIdAsync', list: paintStyles },
          { key: 'strokeStyle', method: 'setStrokeStyleIdAsync', list: paintStyles },
          { key: 'textStyle', method: 'setTextStyleIdAsync', list: textStyles },
          { key: 'effectStyle', method: 'setEffectStyleIdAsync', list: effectStyles },
        ];
        const styleHit = styleSpec.find((s) => typeof raw[s.key] === 'string');
        if (styleHit) {
          const styleName = raw[styleHit.key] as string;
          const style = styleHit.list.find((s) => s.name === styleName);
          if (!style) throw new Error(`${styleHit.key} not found: ${styleName}`);
          const setter = (node as unknown as Record<string, (id: string) => Promise<void>>)[styleHit.method];
          if (typeof setter !== 'function') throw new Error(`${node.type} cannot take ${styleHit.key}`);
          await setter.call(node, style.id);
          bound++;
          continue;
        }
        const prop = raw.property;
        if (typeof prop !== 'string') throw new Error('property (or a *Style key) is required');
        if (typeof raw.variable !== 'string') throw new Error('variable (name or VariableID) is required');
        const variable = await dsVarRef(raw.variable, all);
        const paintMatch = /^(fills|strokes)\[(\d+)\]$/.exec(prop);
        if (paintMatch) {
          const field = paintMatch[1] as 'fills' | 'strokes';
          const idx = Number(paintMatch[2]);
          const geo = node as GeometryMixin;
          if (!(field in node)) throw new Error(`${node.type} has no ${field}`);
          const current = geo[field];
          if (!Array.isArray(current)) throw new Error(`${field} is mixed or missing`);
          const paints = current.slice();
          const p = paints[idx];
          if (!p || p.type !== 'SOLID') throw new Error(`${field}[${idx}] is not a solid paint`);
          paints[idx] = figma.variables.setBoundVariableForPaint(p, 'color', variable);
          geo[field] = paints;
        } else {
          (node as unknown as dsBindable).setBoundVariable(prop, variable);
        }
        bound++;
      } catch (e) {
        errors.push(`binding ${i}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    figma.commitUndo();
    return { data: { bound, errors } };
  },

  // ---------- components ----------

  /** Turn a frame/group into a component. */
  async create_component(args: Args | undefined): Promise<CommandResult> {
    const node = await dsNodeById(dsReqStr(args, 'id'));
    if (node.type === 'PAGE' || node.type === 'DOCUMENT') throw new Error('create_component needs a scene node id');
    const comp = figma.createComponentFromNode(node as SceneNode);
    figma.commitUndo();
    return { data: { id: comp.id, name: comp.name } };
  },

  /** Combine 2+ components into a variant set, placed in the first component's parent. */
  async combine_variants(args: Args | undefined): Promise<CommandResult> {
    const ids = dsStrList(args, 'ids') ?? [];
    if (ids.length < 2) throw new Error('ids needs at least 2 component ids');
    const comps: ComponentNode[] = [];
    for (const id of ids) {
      const n = await dsNodeById(id);
      if (n.type !== 'COMPONENT') throw new Error(`${id} is ${n.type}, expected COMPONENT`);
      comps.push(n);
    }
    const parent = comps[0].parent;
    if (!parent) throw new Error('first component has no parent');
    const set = figma.combineAsVariants(comps, parent as BaseNode & ChildrenMixin);
    const name = dsStr(args, 'name');
    if (name) set.name = name;
    figma.commitUndo();
    let warning: string | undefined;
    try {
      void set.componentPropertyDefinitions;
    } catch (e) {
      warning = `The new set has property errors (${e instanceof Error ? e.message : String(e)}). ` +
        'Usually the variants had their own component properties: combine first, then add properties to the set.';
    }
    return { data: { id: set.id, name: set.name, variants: set.children.length, warning } };
  },

  /** Add (or reuse, same base name and type) a component property, optionally bind child fields to it. */
  async add_component_property(args: Args | undefined): Promise<CommandResult> {
    const node = await dsNodeById(dsReqStr(args, 'id'));
    let target: ComponentNode | ComponentSetNode;
    if (node.type === 'COMPONENT' && node.parent && node.parent.type === 'COMPONENT_SET') {
      target = node.parent as ComponentSetNode;
    } else if (node.type === 'COMPONENT' || node.type === 'COMPONENT_SET') {
      target = node;
    } else {
      throw new Error('add_component_property needs a component or component set id');
    }
    const name = dsReqStr(args, 'name');
    const type = dsReqStr(args, 'type');
    if (!['BOOLEAN', 'TEXT', 'INSTANCE_SWAP', 'VARIANT'].includes(type)) {
      throw new Error('type must be TEXT, BOOLEAN, INSTANCE_SWAP or VARIANT');
    }
    const defaultValue = args ? args.defaultValue : undefined;
    if (typeof defaultValue !== 'string' && typeof defaultValue !== 'boolean') {
      throw new Error('defaultValue (string or boolean) is required');
    }
    const defs = target.componentPropertyDefinitions;
    let key = Object.keys(defs).find((k) => k.split('#')[0] === name && defs[k].type === type);
    const reused = !!key;
    if (!key) key = target.addComponentProperty(name, type as ComponentPropertyType, defaultValue);
    const binds = args && Array.isArray(args.bind) ? args.bind : [];
    for (const b of binds) {
      if (!dsIsRec(b) || typeof b.id !== 'string' || typeof b.field !== 'string') {
        throw new Error('bind items need {id, field}');
      }
      if (!['characters', 'visible', 'mainComponent'].includes(b.field)) {
        throw new Error('bind field must be characters, visible or mainComponent');
      }
      const child = (await dsNodeById(b.id)) as unknown as {
        componentPropertyReferences: Record<string, string> | null;
      };
      child.componentPropertyReferences = { ...(child.componentPropertyReferences ?? {}), [b.field]: key };
    }
    figma.commitUndo();
    return { data: { propertyName: key, reused, type, bound: binds.length } };
  },

  /** Create an instance from a local component id or a library component key. Default parent: current page. */
  async create_instance(args: Args | undefined): Promise<CommandResult> {
    const compKey = dsStr(args, 'componentKey');
    const compId = dsStr(args, 'componentId');
    let comp: ComponentNode;
    if (compKey) {
      comp = await figma.importComponentByKeyAsync(compKey);
    } else if (compId) {
      const n = await dsNodeById(compId);
      if (n.type !== 'COMPONENT') throw new Error(`${compId} is ${n.type}, expected COMPONENT`);
      comp = n;
    } else {
      throw new Error('componentId or componentKey is required');
    }
    const inst = comp.createInstance();
    let parent: BaseNode & ChildrenMixin = figma.currentPage;
    const parentId = dsStr(args, 'parentId');
    if (parentId) {
      const p = await dsNodeById(parentId);
      if (!('children' in p)) throw new Error(`${parentId} cannot hold children`);
      parent = p as BaseNode & ChildrenMixin;
    }
    const index = dsNum(args, 'index');
    if (index !== undefined) parent.insertChild(index, inst);
    else parent.appendChild(inst);
    const x = dsNum(args, 'x');
    const y = dsNum(args, 'y');
    if (x !== undefined) inst.x = x;
    if (y !== undefined) inst.y = y;
    const props = dsPropMap(Object.keys(inst.componentProperties), args ? args.properties : undefined);
    if (Object.keys(props).length > 0) inst.setProperties(props);
    figma.commitUndo();
    return { data: { id: inst.id, name: inst.name, parentId: parent.id, width: inst.width, height: inst.height } };
  },

  /** Set component properties on an instance (base names accepted). */
  async set_instance_props(args: Args | undefined): Promise<CommandResult> {
    const node = await dsNodeById(dsReqStr(args, 'id'));
    if (node.type !== 'INSTANCE') throw new Error(`${node.id} is ${node.type}, expected INSTANCE`);
    const props = dsPropMap(Object.keys(node.componentProperties), args ? args.properties : undefined);
    node.setProperties(props);
    figma.commitUndo();
    return { data: { id: node.id, set: Object.keys(props) } };
  },

  /**
   * Copy overrides (characters, fills, visible) from a source instance to target instances.
   * Children are matched by name path under the instance.
   */
  async copy_instance_overrides(args: Args | undefined): Promise<CommandResult> {
    const src = await dsNodeById(dsReqStr(args, 'sourceId'));
    if (src.type !== 'INSTANCE') throw new Error(`sourceId is ${src.type}, expected INSTANCE`);
    const targetIds = dsStrList(args, 'targetIds') ?? [];
    if (targetIds.length === 0) throw new Error('targetIds (string[]) is required');
    const copied = { characters: 0, fills: 0, visible: 0 };
    const skipped: string[] = [];
    let missing = 0;
    let instances = 0;
    for (const tId of targetIds) {
      const tRoot = await dsNodeById(tId);
      if (tRoot.type !== 'INSTANCE') {
        skipped.push(`${tId}: not an instance`);
        continue;
      }
      instances++;
      for (const o of src.overrides) {
        const srcNode = await figma.getNodeByIdAsync(o.id);
        if (!srcNode) continue;
        const path = dsNamePath(src, srcNode);
        if (!path) continue;
        const tNode = dsFindByPath(tRoot, path);
        if (!tNode) {
          missing++;
          continue;
        }
        const fields = o.overriddenFields;
        if (fields.includes('characters') && srcNode.type === 'TEXT' && tNode.type === 'TEXT') {
          await dsLoadTextFonts(tNode);
          tNode.characters = srcNode.characters;
          copied.characters++;
        }
        if (fields.includes('visible') && 'visible' in srcNode && 'visible' in tNode) {
          (tNode as SceneNode).visible = (srcNode as SceneNode).visible;
          copied.visible++;
        }
        if (fields.includes('fills') && 'fills' in srcNode && 'fills' in tNode) {
          const f = (srcNode as GeometryMixin).fills;
          if (Array.isArray(f)) {
            (tNode as GeometryMixin).fills = JSON.parse(JSON.stringify(f)) as Paint[];
            copied.fills++;
          }
        }
      }
    }
    figma.commitUndo();
    return {
      data: {
        sourceId: src.id,
        overrides: src.overrides.length,
        targetInstances: instances,
        copied,
        missingPaths: missing,
        skipped,
      },
    };
  },

  // ---------- annotations ----------

  /**
   * Set dev annotations on nodes. Items on the same node are grouped. replace=false appends to existing ones.
   * categoryLabel: existing category with that label, else a new one with categoryColor (default blue).
   */
  async set_annotations(args: Args | undefined): Promise<CommandResult> {
    const items = dsArrReq(args, 'items');
    const replace = !!args && args.replace === true;
    const categories = await figma.annotations.getAnnotationCategoriesAsync();
    const byNode = new Map<string, { id: string; name: string; list: dsRec[] }>();
    for (const raw of items) {
      if (!dsIsRec(raw) || typeof raw.id !== 'string') throw new Error('each item needs an id');
      if (typeof raw.label !== 'string' && typeof raw.labelMarkdown !== 'string') {
        throw new Error(`${raw.id}: label or labelMarkdown is required`);
      }
      const entry = byNode.get(raw.id) ?? { id: raw.id, name: '', list: [] };
      entry.list.push(raw);
      byNode.set(raw.id, entry);
    }
    const categoryIdFor = async (label: string, color: unknown): Promise<string> => {
      const hit = categories.find((c) => c.label === label);
      if (hit) return hit.id;
      const c = await figma.annotations.addAnnotationCategoryAsync({
        label,
        color: (typeof color === 'string' ? color : 'blue') as AnnotationCategoryColor,
      });
      categories.push(c);
      return c.id;
    };
    const out: { id: string; name: string; count: number }[] = [];
    for (const entry of byNode.values()) {
      const node = await dsNodeById(entry.id);
      if (!('annotations' in node)) throw new Error(`${entry.id} (${node.type}) cannot carry annotations`);
      const next: Annotation[] = [];
      for (const raw of entry.list) {
        const a: { label?: string; labelMarkdown?: string; categoryId?: string } = {};
        if (typeof raw.label === 'string') a.label = raw.label;
        if (typeof raw.labelMarkdown === 'string') a.labelMarkdown = raw.labelMarkdown;
        if (typeof raw.categoryLabel === 'string') a.categoryId = await categoryIdFor(raw.categoryLabel, raw.categoryColor);
        next.push(a as Annotation);
      }
      const existing = replace ? [] : [...(node as AnnotationsMixin).annotations];
      (node as AnnotationsMixin).annotations = [...existing, ...next];
      out.push({ id: node.id, name: node.name, count: next.length });
    }
    figma.commitUndo();
    return { data: { nodes: out, replace } };
  },

  // ---------- reference overlay ----------

  /**
   * Put a reference image over a frame for comparison.
   * mode "inside" (default): locked image rect named ref:overlay on top of the frame's children.
   * mode "beside": new frame, same size, at frame.x + width + 40, same parent, with the image as fill.
   */
  async reference_overlay(args: Args | undefined): Promise<CommandResult> {
    const frame = await dsNodeById(dsReqStr(args, 'frameId'));
    if (!['FRAME', 'COMPONENT', 'INSTANCE', 'COMPONENT_SET', 'SECTION'].includes(frame.type)) {
      throw new Error(`frameId is ${frame.type}; use a frame, component, instance or section`);
    }
    const f = frame as dsBox & SceneNode;
    const mode = dsStr(args, 'mode') ?? 'inside';
    if (mode !== 'inside' && mode !== 'beside') throw new Error('mode must be inside or beside');
    const opacity = dsNum(args, 'opacity') ?? 0.5;
    const img = figma.createImage(dsBase64ToBytes(dsReqStr(args, 'base64')));
    const paint: ImagePaint = { type: 'IMAGE', imageHash: img.hash, scaleMode: 'FILL', opacity };
    let node: SceneNode;
    if (mode === 'inside') {
      if (!('children' in f)) throw new Error('inside mode needs a frame that holds children');
      const rect = figma.createRectangle();
      rect.name = dsOverlayName;
      f.appendChild(rect);
      rect.resize(f.width, f.height);
      rect.x = 0;
      rect.y = 0;
      if ('layoutMode' in f && f.layoutMode !== 'NONE') rect.layoutPositioning = 'ABSOLUTE';
      rect.fills = [paint];
      rect.locked = true;
      node = rect;
    } else {
      const parent = f.parent;
      if (!parent || !('children' in parent)) throw new Error('beside mode needs the frame to have a parent container');
      const fr = figma.createFrame();
      fr.name = dsOverlayName;
      (parent as dsBox).appendChild(fr);
      fr.resize(f.width, f.height);
      fr.x = f.x + f.width + dsOverlayGap;
      fr.y = f.y;
      fr.fills = [paint];
      fr.clipsContent = true;
      fr.locked = true;
      node = fr;
    }
    figma.commitUndo();
    return { data: { id: node.id, mode, opacity, frameId: f.id } };
  },

  /** Remove overlays created by reference_overlay for a frame (both modes). */
  async remove_overlay(args: Args | undefined): Promise<CommandResult> {
    const f = (await dsNodeById(dsReqStr(args, 'frameId'))) as dsBox & SceneNode;
    const removed: string[] = [];
    if ('children' in f) {
      for (const c of [...f.children]) {
        if (c.name !== dsOverlayName) continue;
        c.locked = false;
        removed.push(c.id);
        c.remove();
      }
    }
    const parent = f.parent;
    if (parent && 'children' in parent) {
      const beside = f.x + f.width + dsOverlayGap;
      for (const c of [...(parent as dsBox).children]) {
        const s = c as SceneNode;
        if (s.id === f.id || s.name !== dsOverlayName) continue;
        if (Math.abs(s.x - beside) > 0.5 || Math.abs(s.y - f.y) > 0.5) continue;
        s.locked = false;
        removed.push(s.id);
        s.remove();
      }
    }
    figma.commitUndo();
    return { data: { frameId: f.id, removed: removed.length, ids: removed } };
  },
});

/** Value for one mode: alias object, color (hex/rgba), or primitive as given. */
function dsVarValue(raw: unknown, type: VariableResolvedDataType, all: Variable[]): VariableValue {
  if (dsIsRec(raw) && typeof raw.alias === 'string') {
    const target = all.find((x) => x.id === raw.alias) ?? all.find((x) => x.name === raw.alias);
    if (!target) throw new Error(`alias target not found: ${raw.alias}`);
    return figma.variables.createVariableAlias(target);
  }
  if (type === 'COLOR') return dsRgba(raw);
  if (type === 'FLOAT' && typeof raw !== 'number') throw new Error('FLOAT value must be a number');
  if (type === 'STRING' && typeof raw !== 'string') throw new Error('STRING value must be a string');
  if (type === 'BOOLEAN' && typeof raw !== 'boolean') throw new Error('BOOLEAN value must be a boolean');
  return raw as VariableValue;
}

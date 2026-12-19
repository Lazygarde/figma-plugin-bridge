// Main thread of the "Design Live Bridge" plugin.
//
// Flow: AI agent -> (MCP / HTTP) -> bridge server -> WebSocket -> ui.html -> postMessage -> this file.
// This file has access to `figma.*` but NOT to the network, so the UI iframe owns the WebSocket
// and forwards every command here as { type: 'command', reqId, cmd, args }.

figma.showUI(__html__, { width: 360, height: 440, title: 'Design Live Bridge', themeColors: true });

type Args = Record<string, unknown>;

interface CommandMessage {
  type: 'command';
  reqId: string;
  cmd: string;
  args?: Args;
}

interface ThinNode {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  childCount?: number;
  children?: ThinNode[];
}

// ---------- helpers ----------

/** With documentAccess "dynamic-page", nodes on other pages must be loaded before use. */
async function ensurePageLoaded(node: BaseNode): Promise<void> {
  let cur: BaseNode | null = node;
  while (cur && cur.type !== 'PAGE' && cur.type !== 'DOCUMENT') cur = cur.parent;
  if (cur && cur.type === 'PAGE') await cur.loadAsync();
}

/** Resolve a target node: explicit id > first selected node > current page. */
async function resolveNode(args: Args | undefined): Promise<BaseNode> {
  const id = args && typeof args.id === 'string' ? args.id : undefined;
  if (id) {
    const node = await figma.getNodeByIdAsync(id);
    if (!node) throw new Error(`Node not found: ${id}`);
    await ensurePageLoaded(node);
    return node;
  }
  const sel = figma.currentPage.selection;
  if (sel.length > 0) return sel[0];
  return figma.currentPage;
}

function numArg(args: Args | undefined, key: string, fallback: number): number {
  const v = args ? args[key] : undefined;
  return typeof v === 'number' && isFinite(v) ? v : fallback;
}

function thin(node: BaseNode, depth: number): ThinNode {
  const out: ThinNode = { id: node.id, name: node.name, type: node.type };
  if ('visible' in node) out.visible = node.visible;
  if ('x' in node) {
    out.x = Math.round(node.x * 100) / 100;
    out.y = Math.round(node.y * 100) / 100;
  }
  if ('width' in node) {
    out.width = Math.round(node.width * 100) / 100;
    out.height = Math.round(node.height * 100) / 100;
  }
  if ('children' in node) {
    out.childCount = node.children.length;
    if (depth > 0) out.children = node.children.map((c) => thin(c, depth - 1));
  }
  return out;
}

/** Truncate a REST-style JSON tree to `depth` levels of children to keep payloads small. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function pruneDepth(json: any, depth: number): any {
  if (!json || typeof json !== 'object') return json;
  if (Array.isArray(json.children)) {
    if (depth <= 0) {
      json.childCount = json.children.length;
      delete json.children;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      json.children = json.children.map((c: any) => pruneDepth(c, depth - 1));
    }
  }
  return json;
}

// ---------- variables (VariableID -> token name) ----------

interface ResolvedVariable {
  name: string;
  collection: string;
  type: string;
  remote: boolean;
  description: string;
  scopes: VariableScope[];
  codeSyntax?: Record<string, string | undefined>;
  valuesByMode: Record<string, unknown>;
}
type VarLookup = ResolvedVariable | { unresolved: true };

const varCache = new Map<string, VarLookup>();

function toHex(c: { r: number; g: number; b: number; a?: number }): string {
  const h = (n: number) => Math.round(n * 255).toString(16).padStart(2, '0').toUpperCase();
  const a = c.a === undefined || c.a >= 1 ? '' : h(c.a);
  return `#${h(c.r)}${h(c.g)}${h(c.b)}${a}`;
}

/** Deep copy with every {r,g,b[,a]} color object turned into hex (paints, gradient stops, effects). */
function hexColors(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(hexColors);
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (typeof o.r === 'number' && typeof o.g === 'number' && typeof o.b === 'number' && Object.keys(o).every((k) => 'rgba'.includes(k))) {
      return toHex(o as unknown as RGBA);
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) out[k] = hexColors(v);
    return out;
  }
  return value;
}

/** Make a variable value readable: colors -> hex, aliases -> { alias: "token/name" }. */
async function formatVarValue(v: VariableValue): Promise<unknown> {
  if (typeof v === 'object' && v !== null) {
    if ('type' in v && v.type === 'VARIABLE_ALIAS') {
      const target = await figma.variables.getVariableByIdAsync(v.id);
      return { alias: target ? target.name : v.id };
    }
    if ('r' in v && 'g' in v && 'b' in v) return toHex(v as RGBA);
  }
  return v;
}

/** One readable shape for a variable, used by both resolve_variables and get_variables. */
async function describeVariable(v: Variable, col: VariableCollection | null): Promise<ResolvedVariable> {
  const modeName = new Map((col ? col.modes : []).map((m) => [m.modeId, m.name]));
  const valuesByMode: Record<string, unknown> = {};
  for (const [modeId, val] of Object.entries(v.valuesByMode)) {
    valuesByMode[modeName.get(modeId) ?? modeId] = await formatVarValue(val);
  }
  return {
    name: v.name,
    collection: col ? col.name : '',
    type: v.resolvedType,
    remote: v.remote,
    description: v.description,
    scopes: v.scopes,
    codeSyntax: v.codeSyntax as Record<string, string | undefined>,
    valuesByMode,
  };
}

async function resolveVariableId(id: string): Promise<VarLookup> {
  const cached = varCache.get(id);
  if (cached) return cached;
  let out: VarLookup = { unresolved: true };
  try {
    const v = await figma.variables.getVariableByIdAsync(id);
    if (v) {
      const col = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
      out = await describeVariable(v, col);
    }
  } catch (_e) {
    // keep unresolved
  }
  varCache.set(id, out);
  return out;
}

/** Collect every VARIABLE_ALIAS object in a JSON tree. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectAliases(json: any, acc: any[] = []): any[] {
  if (Array.isArray(json)) {
    for (const x of json) collectAliases(x, acc);
  } else if (json && typeof json === 'object') {
    if (json.type === 'VARIABLE_ALIAS' && typeof json.id === 'string') acc.push(json);
    for (const k of Object.keys(json)) collectAliases(json[k], acc);
  }
  return acc;
}

/** Annotate aliases in-place with `name` and return a top-level { id: ResolvedVariable } map. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function annotateVariables(json: any): Promise<Record<string, VarLookup>> {
  const aliases = collectAliases(json);
  const map: Record<string, VarLookup> = {};
  for (const a of aliases) {
    if (!(a.id in map)) map[a.id] = await resolveVariableId(a.id);
    const r = map[a.id];
    if ('name' in r) a.name = r.name;
  }
  return map;
}

// ---------- image fills (imageRef -> raw bytes) ----------

interface ImageUse {
  imageRef: string;
  nodeId: string;
  nodeName: string;
  where: 'fills' | 'strokes';
  paintIndex: number;
  visible: boolean;
  opacity: number;
  blendMode: string;
  scaleMode: string;
  imageTransform?: Transform;
  scalingFactor?: number;
  rotation?: number;
}

const MAX_WALK = 5000;

function collectImageUses(root: BaseNode): ImageUse[] {
  const uses: ImageUse[] = [];
  let visited = 0;
  const walk = (n: BaseNode) => {
    if (++visited > MAX_WALK) return;
    for (const where of ['fills', 'strokes'] as const) {
      if (!(where in n)) continue;
      const paints = (n as GeometryMixin)[where];
      if (!Array.isArray(paints)) continue; // figma.mixed on text
      paints.forEach((p: Paint, i: number) => {
        if (p.type === 'IMAGE' && p.imageHash) {
          uses.push({
            imageRef: p.imageHash,
            nodeId: n.id,
            nodeName: n.name,
            where,
            paintIndex: i,
            visible: p.visible !== false,
            opacity: p.opacity ?? 1,
            blendMode: p.blendMode ?? 'NORMAL',
            scaleMode: p.scaleMode,
            imageTransform: p.imageTransform,
            scalingFactor: p.scalingFactor,
            rotation: p.rotation,
          });
        }
      });
    }
    if ('children' in n) for (const c of n.children) walk(c);
  };
  walk(root);
  return uses;
}

function sniffImage(b: Uint8Array): { ext: string; mime: string } {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { ext: 'png', mime: 'image/png' };
  if (b[0] === 0xff && b[1] === 0xd8) return { ext: 'jpg', mime: 'image/jpeg' };
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { ext: 'gif', mime: 'image/gif' };
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return { ext: 'bin', mime: 'application/octet-stream' };
}

// ---------- components / annotations / reactions (read-only) ----------

/** Every node of a subtree (root included), capped at MAX_WALK. */
function flattenTree(root: BaseNode): { nodes: BaseNode[]; truncated: boolean } {
  const nodes: BaseNode[] = [];
  const walk = (n: BaseNode) => {
    if (nodes.length >= MAX_WALK) return;
    nodes.push(n);
    if ('children' in n) for (const c of n.children) walk(c);
  };
  walk(root);
  return { nodes, truncated: nodes.length >= MAX_WALK };
}

/** Name of a node by id, or null if it cannot be read (e.g. removed node). */
async function nodeNameOf(id: string): Promise<string | null> {
  try {
    const n = await figma.getNodeByIdAsync(id);
    return n ? n.name : null;
  } catch (_e) {
    return null;
  }
}

function variantOf(c: ComponentNode) {
  return { id: c.id, name: c.name, variantProperties: c.variantProperties, width: c.width, height: c.height };
}

/** Plain JSON of a component property definitions map (name -> type, default, options). */
function propDefs(defs: ComponentPropertyDefinitions) {
  const out: Record<string, { type: string; defaultValue: string | boolean; variantOptions?: string[]; preferredValues?: InstanceSwapPreferredValue[] }> = {};
  for (const [name, d] of Object.entries(defs)) {
    out[name] = { type: d.type, defaultValue: d.defaultValue, variantOptions: d.variantOptions, preferredValues: d.preferredValues };
  }
  return out;
}

/** Component set summary. variantGroupProperties is derived from VARIANT definitions (the typed field is deprecated). */
function describeSet(set: ComponentSetNode) {
  let defs: ComponentPropertyDefinitions = {};
  let error: string | undefined;
  try {
    defs = set.componentPropertyDefinitions;
  } catch (e) {
    error = `Component set has errors in Figma: ${e instanceof Error ? e.message : String(e)}`;
  }
  const variantGroupProperties: Record<string, string[]> = {};
  for (const [name, d] of Object.entries(defs)) {
    if (d.type === 'VARIANT') variantGroupProperties[name] = d.variantOptions ?? [];
  }
  return {
    id: set.id,
    name: set.name,
    description: set.description,
    documentationLinks: set.documentationLinks.map((l) => l.uri),
    variantGroupProperties,
    componentPropertyDefinitions: propDefs(defs),
    variants: set.children.filter((c): c is ComponentNode => c.type === 'COMPONENT').map(variantOf),
    error,
  };
}

/** Category of an annotation, cached per call. */
const categoryCache = new Map<string, { id: string; label: string; color: string } | null>();
async function categoryOf(id: string): Promise<{ id: string; label: string; color: string } | null> {
  if (categoryCache.has(id)) return categoryCache.get(id) ?? null;
  let out: { id: string; label: string; color: string } | null = null;
  try {
    const c = await figma.annotations.getAnnotationCategoryByIdAsync(id);
    if (c) out = { id: c.id, label: c.label, color: c.color };
  } catch (_e) {
    // unknown category: leave null
  }
  categoryCache.set(id, out);
  return out;
}

interface ActionOut {
  type: string;
  navigation?: string;
  destinationId?: string | null;
  destinationName?: string | null;
  transition?: { type: string; duration: number } | null;
  url?: string;
  openInNewTab?: boolean;
}

async function formatAction(a: Action): Promise<ActionOut> {
  if (a.type === 'NODE') {
    return {
      type: a.type,
      navigation: a.navigation,
      destinationId: a.destinationId,
      destinationName: a.destinationId ? await nodeNameOf(a.destinationId) : null,
      transition: a.transition ? { type: a.transition.type, duration: a.transition.duration } : null,
    };
  }
  if (a.type === 'URL') return { type: a.type, url: a.url, openInNewTab: a.openInNewTab };
  return { type: a.type };
}

// ---------- commands ----------

interface CommandResult {
  data?: unknown;
  bytes?: Uint8Array;
  mime?: string;
  /** Several binary outputs (e.g. image fills). */
  files?: { name: string; bytes: Uint8Array; mime: string }[];
}

const commands: Record<string, (args: Args | undefined) => Promise<CommandResult>> = {
  async ping() {
    return {
      data: {
        fileName: figma.root.name,
        page: figma.currentPage.name,
        pageId: figma.currentPage.id,
        selectionCount: figma.currentPage.selection.length,
        editorType: figma.editorType,
      },
    };
  },

  async get_selection() {
    return { data: figma.currentPage.selection.map((n) => thin(n, 0)) };
  },

  async get_pages() {
    // Under dynamic-page, children of a page that is not loaded cannot be read: childCount is omitted there.
    return {
      data: figma.root.children.map((p) => {
        let childCount: number | undefined;
        try {
          childCount = p.children.length;
        } catch (_e) {
          childCount = undefined;
        }
        return { id: p.id, name: p.name, current: p === figma.currentPage, childCount };
      }),
    };
  },

  /** Thin layer tree (id/name/type/bounds). Cheap way for an agent to browse before fetching details. */
  async get_metadata(args) {
    const node = await resolveNode(args);
    return { data: thin(node, numArg(args, 'depth', 2)) };
  },

  /** Full node properties (REST-compatible JSON: fills, effects, text style, auto layout, constraints...). */
  async get_node(args) {
    const node = await resolveNode(args);
    if (node.type === 'PAGE' || node.type === 'DOCUMENT') {
      throw new Error('get_node needs a frame/component node id. Use get_metadata to browse pages.');
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const json: any = await (node as SceneNode).exportAsync({ format: 'JSON_REST_V1' });
    const depth = numArg(args, 'depth', 10);
    if (json && json.document) json.document = pruneDepth(json.document, depth);
    // Default on: every VARIABLE_ALIAS gets a `name`, and a top-level `variables` map holds token details.
    if (!args || args.resolveVariables !== false) json.variables = await annotateVariables(json);
    return { data: json };
  },

  /** Turn VariableIDs into token name, collection, type, per-mode values and Android code syntax. */
  async resolve_variables(args) {
    const ids = args && Array.isArray(args.ids) ? args.ids.filter((x): x is string => typeof x === 'string') : [];
    if (ids.length === 0) throw new Error('ids (string[]) is required');
    const out: Record<string, VarLookup> = {};
    for (const id of ids) out[id] = await resolveVariableId(id);
    return { data: out };
  },

  /** Find image fills/strokes (imageRef) in a subtree, with the transform/blend info needed to reproduce them. */
  async list_image_fills(args) {
    const root = await resolveNode(args);
    const uses = collectImageUses(root);
    const byRef = new Map<string, ImageUse[]>();
    for (const u of uses) byRef.set(u.imageRef, [...(byRef.get(u.imageRef) ?? []), u]);
    const images = [];
    for (const [imageRef, usedBy] of byRef) {
      const img = figma.getImageByHash(imageRef);
      const size = img ? await img.getSizeAsync() : null;
      images.push({ imageRef, width: size?.width, height: size?.height, usedBy });
    }
    return { data: { root: { id: root.id, name: root.name }, images } };
  },

  /** Raw original bytes of image fills. Pass `imageRef` for one image, or `id` for all images under a node. */
  async export_image_fills(args) {
    let refs: string[];
    let usedBy: ImageUse[] = [];
    if (args && typeof args.imageRef === 'string') {
      refs = [args.imageRef];
    } else {
      const root = await resolveNode(args);
      usedBy = collectImageUses(root);
      refs = [...new Set(usedBy.map((u) => u.imageRef))];
    }
    const files: { name: string; bytes: Uint8Array; mime: string }[] = [];
    const images = [];
    for (const imageRef of refs) {
      const img = figma.getImageByHash(imageRef);
      if (!img) {
        images.push({ imageRef, error: 'image not found in this file' });
        continue;
      }
      const bytes = await img.getBytesAsync();
      const size = await img.getSizeAsync();
      const { ext, mime } = sniffImage(bytes);
      const fileName = `fill_${imageRef.slice(0, 16)}.${ext}`;
      files.push({ name: fileName, bytes, mime });
      images.push({
        imageRef,
        fileName,
        mime,
        width: size.width,
        height: size.height,
        usedBy: usedBy.filter((u) => u.imageRef === imageRef),
      });
    }
    return { data: { images }, files };
  },

  /** PNG / JPG / SVG render of a node. Bytes are returned separately; the bridge saves them to disk. */
  async export_image(args) {
    const node = await resolveNode(args);
    if (node.type === 'PAGE' || node.type === 'DOCUMENT') throw new Error('export_image needs a scene node id.');
    const fmt = args && typeof args.format === 'string' ? args.format.toUpperCase() : 'PNG';
    const scale = numArg(args, 'scale', 2);
    let bytes: Uint8Array;
    let mime: string;
    if (fmt === 'SVG') {
      bytes = await (node as SceneNode).exportAsync({ format: 'SVG' });
      mime = 'image/svg+xml';
    } else if (fmt === 'JPG') {
      bytes = await (node as SceneNode).exportAsync({ format: 'JPG', constraint: { type: 'SCALE', value: scale } });
      mime = 'image/jpeg';
    } else {
      bytes = await (node as SceneNode).exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } });
      mime = 'image/png';
    }
    // SVG is vector: no scale (the file name then has no @Nx suffix).
    return { data: { id: node.id, name: node.name, format: fmt, scale: fmt === 'SVG' ? undefined : scale }, bytes, mime };
  },

  /** Local variable collections (color / spacing / typography tokens), same value format as resolve_variables. */
  async get_variables() {
    const collections = await figma.variables.getLocalVariableCollectionsAsync();
    const variables = await figma.variables.getLocalVariablesAsync();
    const data = [];
    for (const c of collections) {
      const items = [];
      for (const v of variables.filter((x) => x.variableCollectionId === c.id)) {
        items.push({ id: v.id, ...(await describeVariable(v, c)) });
      }
      data.push({ id: c.id, name: c.name, modes: c.modes, variables: items });
    }
    return { data };
  },

  /** Local paint / text / effect styles (e.g. drop shadows). */
  async get_styles() {
    const [paint, text, effect] = await Promise.all([
      figma.getLocalPaintStylesAsync(),
      figma.getLocalTextStylesAsync(),
      figma.getLocalEffectStylesAsync(),
    ]);
    return {
      data: {
        paint: paint.map((s) => ({ id: s.id, name: s.name, paints: hexColors(s.paints) })),
        text: text.map((s) => ({
          id: s.id,
          name: s.name,
          fontName: s.fontName,
          fontSize: s.fontSize,
          lineHeight: s.lineHeight,
          letterSpacing: s.letterSpacing,
          textCase: s.textCase,
          textDecoration: s.textDecoration,
        })),
        effect: effect.map((s) => ({ id: s.id, name: s.name, effects: hexColors(s.effects) })),
      },
    };
  },

  /** Component set (variants + Compose-style props), component (variant or standalone) or instance (main, props, overrides). */
  async get_component(args) {
    const node = await resolveNode(args);
    if (node.type === 'COMPONENT_SET') {
      return { data: describeSet(node) };
    }
    if (node.type === 'COMPONENT') {
      // Never read componentPropertyDefinitions on a variant: it throws. The set has them.
      const parent = node.parent;
      const set = parent && parent.type === 'COMPONENT_SET' ? (parent as ComponentSetNode) : null;
      return {
        data: {
          id: node.id,
          name: node.name,
          type: node.type,
          key: node.key,
          remote: node.remote,
          description: node.description,
          documentationLinks: node.documentationLinks.map((l) => l.uri),
          variantProperties: node.variantProperties,
          componentPropertyDefinitions: set ? null : propDefs(node.componentPropertyDefinitions),
          parentSet: set ? describeSet(set) : null,
        },
      };
    }
    if (node.type === 'INSTANCE') {
      const main = await node.getMainComponentAsync();
      let mainOut: unknown = null;
      if (main) {
        const mainSet = main.parent && main.parent.type === 'COMPONENT_SET' ? main.parent : null;
        mainOut = {
          id: main.id,
          name: main.name,
          key: main.key,
          remote: main.remote,
          description: main.description,
          parentSetName: mainSet ? mainSet.name : null,
        };
      }
      const componentProperties: Record<string, { type: string; value: string | boolean }> = {};
      for (const [name, p] of Object.entries(node.componentProperties)) {
        componentProperties[name] = { type: p.type, value: p.value };
      }
      const overrides = [];
      for (const o of node.overrides) {
        overrides.push({ id: o.id, nodeName: await nodeNameOf(o.id), overriddenFields: o.overriddenFields });
      }
      return {
        data: {
          id: node.id,
          name: node.name,
          type: node.type,
          main: mainOut,
          variantProperties: node.variantProperties,
          componentProperties,
          overrides,
        },
      };
    }
    throw new Error('get_component needs an instance, component or component set id.');
  },

  /** Dev-handoff notes (annotations) on a node and its subtree. */
  async get_annotations(args) {
    const root = await resolveNode(args);
    const { nodes, truncated } = flattenTree(root);
    const items = [];
    for (const n of nodes) {
      if (!('annotations' in n)) continue;
      for (const a of (n as AnnotationsMixin).annotations) {
        items.push({
          nodeId: n.id,
          nodeName: n.name,
          label: a.label ?? null,
          labelMarkdown: a.labelMarkdown ?? null,
          properties: (a.properties ?? []).map((p) => p.type),
          category: a.categoryId ? await categoryOf(a.categoryId) : null,
        });
      }
    }
    categoryCache.clear();
    return { data: { root: { id: root.id, name: root.name }, truncated, items } };
  },

  /** Prototype reactions (trigger + actions) on a node and its subtree. */
  async get_reactions(args) {
    const root = await resolveNode(args);
    const { nodes, truncated } = flattenTree(root);
    const items = [];
    for (const n of nodes) {
      if (!('reactions' in n)) continue;
      const reactions = (n as ReactionMixin).reactions;
      if (!reactions || reactions.length === 0) continue;
      for (const r of reactions) {
        const acts = r.actions ?? (r.action ? [r.action] : []);
        const actions = [];
        for (const a of acts) actions.push(await formatAction(a));
        items.push({ nodeId: n.id, nodeName: n.name, trigger: r.trigger, actions });
      }
    }
    return { data: { root: { id: root.id, name: root.name }, truncated, items } };
  },
};

// Commands defined above are read-only. write.ts and ds.ts add write commands later (same code.js).
const READ_COMMANDS = new Set([...Object.keys(commands), 'list_fonts', 'load_fonts']); // fonts: no file change

// Safety switches set from the plugin UI. Off on every launch.
const uiSettings = { allowWrite: false, allowExec: false };

// ---------- message plumbing ----------

type UiMessage =
  | CommandMessage
  | { type: 'close' }
  | { type: 'settings'; allowWrite: boolean; allowExec: boolean }
  | { type: 'focus'; id: string }
  | { type: 'ready' };

/** Select a node and zoom to it, switching page if needed (clicked id in the UI log). */
async function focusNode(id: string): Promise<void> {
  const node = await figma.getNodeByIdAsync(id);
  if (!node || node.type === 'DOCUMENT') {
    figma.notify(`Node not found: ${id}`);
    return;
  }
  if (node.type === 'PAGE') {
    await figma.setCurrentPageAsync(node);
    return;
  }
  let page: BaseNode | null = node.parent;
  while (page && page.type !== 'PAGE') page = page.parent;
  if (page && page.type === 'PAGE' && page !== figma.currentPage) await figma.setCurrentPageAsync(page);
  figma.currentPage.selection = [node as SceneNode];
  figma.viewport.scrollAndZoomIntoView([node as SceneNode]);
}

figma.ui.onmessage = async (msg: UiMessage) => {
  if (msg.type === 'close') {
    figma.closePlugin();
    return;
  }
  if (msg.type === 'settings') {
    uiSettings.allowWrite = msg.allowWrite === true;
    uiSettings.allowExec = msg.allowExec === true;
    return;
  }
  if (msg.type === 'ready') {
    figma.ui.postMessage({
      type: 'init',
      readCommands: [...READ_COMMANDS],
      fileName: figma.root.name,
      selection: figma.currentPage.selection.map((n) => thin(n, 0)),
    });
    return;
  }
  if (msg.type === 'focus') {
    await focusNode(msg.id).catch((e) => figma.notify(String(e)));
    return;
  }
  if (msg.type !== 'command') return;

  const handler = commands[msg.cmd];
  if (!handler) {
    figma.ui.postMessage({ type: 'result', reqId: msg.reqId, ok: false, error: `Unknown command: ${msg.cmd}` });
    return;
  }
  const blocked = msg.cmd === 'exec' && !uiSettings.allowExec
    ? 'exec is disabled in the plugin window. Ask the user to turn on "Allow exec".'
    : !READ_COMMANDS.has(msg.cmd) && !uiSettings.allowWrite
      ? `${msg.cmd} writes to the file, and writing is disabled in the plugin window. Ask the user to turn on "Allow write".`
      : null;
  if (blocked) {
    figma.ui.postMessage({ type: 'result', reqId: msg.reqId, ok: false, error: blocked, blocked: true });
    return;
  }
  try {
    varCache.clear(); // variable values can change between calls
    const res = await handler(msg.args);
    figma.ui.postMessage({
      type: 'result',
      reqId: msg.reqId,
      ok: true,
      data: res.data,
      bytes: res.bytes,
      mime: res.mime,
      files: res.files,
    });
  } catch (e) {
    figma.ui.postMessage({
      type: 'result',
      reqId: msg.reqId,
      ok: false,
      error: e instanceof Error ? e.message : String(e),
    });
  }
};

// Let the UI show the current selection.
figma.on('selectionchange', () => {
  figma.ui.postMessage({
    type: 'selection',
    selection: figma.currentPage.selection.map((n) => thin(n, 0)),
  });
});

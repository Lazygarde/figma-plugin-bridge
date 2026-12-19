// MCP tools for design-system WRITE commands (styles, variables, tokens, components, annotations, overlay).
// Each tool forwards to the plugin command of the same name (ds.ts). Wired in by mcp.mjs via registerDsTools(server, call, z).

import { readFileSync } from 'node:fs';

const idSchema = (what) => `Node id like "12:34" (${what}). Writes never default to the selection.`;

export function registerDsTools(server, call, z) {
  const color = z
    .union([z.string(), z.object({ r: z.number(), g: z.number(), b: z.number(), a: z.number().optional() })])
    .describe('"#RRGGBB" or "#RRGGBBAA", or {r,g,b,a} with 0..1 channels');
  const unitValue = z.union([z.number(), z.object({ value: z.number(), unit: z.enum(['PIXELS', 'PERCENT']) })]);
  const propValue = z.union([z.string(), z.boolean()]);

  server.registerTool('figma_upsert_paint_style', {
    description: 'Create or update a local paint style by name (same name = update). Give `color` for one solid fill, or `paints` for several. Returns {id, created}.',
    inputSchema: {
      name: z.string().describe('Style name, "/" makes groups, e.g. "Brand/Primary"'),
      color: color.optional(),
      paints: z.array(z.any()).optional().describe('Raw Figma paints (gradients, images, several solids)'),
      description: z.string().optional(),
    },
  }, (a) => call('upsert_paint_style', a));

  server.registerTool('figma_upsert_text_style', {
    description: 'Create or update a local text style by name. Loads the font itself; the font must exist in Figma. Returns {id, created}.',
    inputSchema: {
      name: z.string(),
      fontFamily: z.string(),
      fontStyle: z.string().optional().describe('e.g. "Regular", "Bold" (default Regular)'),
      fontSize: z.number(),
      lineHeight: z.union([z.number(), z.literal('AUTO'), z.object({ value: z.number(), unit: z.enum(['PIXELS', 'PERCENT']) })]).optional().describe('px number, "AUTO", or {value, unit}'),
      letterSpacing: unitValue.optional().describe('px number or {value, unit}'),
      description: z.string().optional(),
    },
  }, (a) => call('upsert_text_style', a));

  server.registerTool('figma_upsert_effect_style', {
    description: 'Create or update a local effect style (drop/inner shadow, blur) by name. effects: Figma Effect objects, colors as hex or {r,g,b,a}. Returns {id, created}.',
    inputSchema: {
      name: z.string(),
      effects: z.array(z.any()).describe('e.g. [{type:"DROP_SHADOW", color:"#00000033", offset:{x:0,y:2}, radius:8, spread:0, visible:true, blendMode:"NORMAL"}]'),
      description: z.string().optional(),
    },
  }, (a) => call('upsert_effect_style', a));

  server.registerTool('figma_upsert_variable_collection', {
    description: 'Create or update a variable collection by name and make sure the given modes exist. Returns {id, created, modes: {modeName: modeId}}. Create the collection before its variables.',
    inputSchema: {
      name: z.string(),
      modes: z.array(z.string()).optional().describe('Mode names, first one is the default (e.g. ["Light","Dark"])'),
    },
  }, (a) => call('upsert_variable_collection', a));

  server.registerTool('figma_upsert_variables', {
    description: 'Batch create-or-update variables by name in one collection (name or id). values: {modeName: value} per mode, or one value for all modes. Alias value: {alias: "other/variable"}. Returns {collection, created, updated}.',
    inputSchema: {
      collection: z.string().describe('Collection name or id (must exist: see figma_upsert_variable_collection)'),
      variables: z.array(
        z.object({
          name: z.string().describe('Token name, "/" makes groups, e.g. "color/brand/primary"'),
          type: z.enum(['COLOR', 'FLOAT', 'STRING', 'BOOLEAN']),
          values: z.any().optional().describe('{modeName: value} or a single value. COLOR: hex or {r,g,b,a}. Alias: {alias: "name or VariableID"}'),
          codeSyntax: z.object({ WEB: z.string().optional(), ANDROID: z.string().optional(), iOS: z.string().optional() }).optional(),
          scopes: z.array(z.string()).optional().describe('e.g. ["ALL_FILLS"], ["FRAME_FILL"], ["CORNER_RADIUS"]'),
          description: z.string().optional(),
        }),
      ).min(1),
    },
  }, (a) => call('upsert_variables', a));

  server.registerTool('figma_bind_tokens', {
    description: 'Bind variables or styles to node fields. Binding forms: {id, property, variable} for fields like itemSpacing, paddingLeft, cornerRadius, topLeftRadius, width, opacity, fontSize, lineHeight; {id, property:"fills[0]", variable} for a solid paint color (or "strokes[i]"); {id, fillStyle|strokeStyle|textStyle|effectStyle: "Style name"}. Returns {bound, errors[]}.',
    inputSchema: {
      bindings: z.array(
        z.object({
          id: z.string().describe(idSchema('target node')),
          property: z.string().optional().describe('Field name, or "fills[i]" / "strokes[i]"'),
          variable: z.string().optional().describe('Variable name or VariableID'),
          fillStyle: z.string().optional(),
          strokeStyle: z.string().optional(),
          textStyle: z.string().optional(),
          effectStyle: z.string().optional(),
        }),
      ).min(1),
    },
  }, (a) => call('bind_tokens', a));

  server.registerTool('figma_create_component', {
    description: 'Turn a frame or group into a component (figma.createComponentFromNode). Returns {id, name}.',
    inputSchema: { id: z.string().describe(idSchema('frame or group')) },
  }, (a) => call('create_component', a));

  server.registerTool('figma_combine_variants', {
    description: 'Combine 2+ components into one variant set, placed where the first component is. Name the variant properties later with figma_add_component_property (type VARIANT). Returns {id, name, variants}.',
    inputSchema: {
      ids: z.array(z.string()).min(2).describe('Component ids'),
      name: z.string().optional().describe('Name for the new component set'),
    },
  }, (a) => call('combine_variants', a));

  server.registerTool('figma_add_component_property', {
    description: 'Add a component property (TEXT, BOOLEAN, INSTANCE_SWAP or VARIANT) to a component set or component. Same name and type as an existing one is reused. bind links child layers to it: field characters (text), visible (layer), mainComponent (instance swap). Returns {propertyName, reused}.',
    inputSchema: {
      id: z.string().describe(idSchema('component set or component')),
      name: z.string(),
      type: z.enum(['TEXT', 'BOOLEAN', 'INSTANCE_SWAP', 'VARIANT']),
      defaultValue: propValue.describe('String or boolean; for INSTANCE_SWAP a component id'),
      bind: z.array(z.object({
        id: z.string().describe('Child layer id inside the component'),
        field: z.enum(['characters', 'visible', 'mainComponent']),
      })).optional(),
    },
  }, (a) => call('add_component_property', a));

  server.registerTool('figma_create_instance', {
    description: 'Create an instance of a local component (componentId) or a library component (componentKey). Default parent is the current page; pass parentId to place it. Optional properties use base names. Returns {id, name, parentId, width, height}.',
    inputSchema: {
      componentId: z.string().optional(),
      componentKey: z.string().optional().describe('Library component key (for components from other files)'),
      parentId: z.string().optional().describe(idSchema('parent frame or page')),
      index: z.number().int().min(0).optional().describe('Child index inside parent'),
      x: z.number().optional(),
      y: z.number().optional(),
      properties: z.record(propValue).optional(),
    },
  }, (a) => call('create_instance', a));

  server.registerTool('figma_set_instance_props', {
    description: 'Set component property values on an instance. Keys are property base names (e.g. "Label": "Save"). Returns {id, set}.',
    inputSchema: {
      id: z.string().describe(idSchema('instance')),
      properties: z.record(propValue),
    },
  }, (a) => call('set_instance_props', a));

  server.registerTool('figma_copy_instance_overrides', {
    description: 'Copy overrides from a source instance to target instances. Copies text (characters), fills and visibility, matched by layer name path. Returns counts and missing paths.',
    inputSchema: {
      sourceId: z.string().describe(idSchema('instance to copy from')),
      targetIds: z.array(z.string()).min(1).describe('Instances to copy onto'),
    },
  }, (a) => call('copy_instance_overrides', a));

  server.registerTool('figma_set_annotations', {
    description: 'Set dev-handoff annotations on nodes. label or labelMarkdown is the note; categoryLabel picks or creates an annotation category (categoryColor used when new, default blue). replace=true drops existing annotations on those nodes first. Returns {nodes}.',
    inputSchema: {
      items: z.array(z.object({
        id: z.string().describe(idSchema('annotated node')),
        label: z.string().optional(),
        labelMarkdown: z.string().optional(),
        categoryLabel: z.string().optional(),
        categoryColor: z.enum(['yellow', 'orange', 'red', 'pink', 'violet', 'blue', 'teal', 'green']).optional(),
      })).min(1),
      replace: z.boolean().optional().describe('Remove existing annotations on the touched nodes first (default false)'),
    },
  }, (a) => call('set_annotations', a));

  server.registerTool('figma_reference_overlay', {
    description: 'Put a reference image over a frame to compare against the design. Give imagePath (local PNG/JPG file, read by the bridge) or base64. mode "inside" (default): locked image layer on top of the frame named ref:overlay. mode "beside": new frame of the same size, 40px to the right, with the image. Returns {id}. Remove with figma_remove_overlay.',
    inputSchema: {
      frameId: z.string().describe(idSchema('frame to compare against')),
      imagePath: z.string().optional().describe('Absolute path to a local image file on the bridge machine'),
      base64: z.string().optional().describe('Image bytes as base64 (used when imagePath is not given)'),
      opacity: z.number().min(0).max(1).optional().describe('Image opacity (default 0.5)'),
      mode: z.enum(['inside', 'beside']).optional().describe('Default inside'),
    },
  }, (a) => {
    const { imagePath, ...rest } = a;
    let base64 = rest.base64;
    if (imagePath) {
      try {
        base64 = readFileSync(imagePath).toString('base64');
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: `Cannot read imagePath: ${e instanceof Error ? e.message : String(e)}` }] };
      }
    }
    if (!base64) return { isError: true, content: [{ type: 'text', text: 'Give imagePath or base64.' }] };
    return call('reference_overlay', { ...rest, base64 });
  });

  server.registerTool('figma_remove_overlay', {
    description: 'Remove reference overlays (ref:overlay layers or frames) that figma_reference_overlay added for a frame. Returns {removed}.',
    inputSchema: { frameId: z.string().describe(idSchema('frame that had the overlay')) },
  }, (a) => call('remove_overlay', a));
}

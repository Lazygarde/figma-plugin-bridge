import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Live test of the write tools against the Figma file that has the plugin open.
// Needs: plugin window open with "Allow write" ticked. Writes a new page, a variable collection
// "Bridge Test Tokens" and styles "Bridge Test/..." into that file: run it on a scratch file.
//   node bridge/live-write-test.mjs
const BR = path.dirname(fileURLToPath(import.meta.url));
const c = new Client({ name: 'wtest', version: '0' });
await c.connect(new StdioClientTransport({ command: 'node', args: [BR + '/mcp.mjs'], env: { ...process.env, FIGMA_WRITE: '1' }, stderr: 'ignore' }));
let pass = 0, fail = 0;
const call = async (name, args, check, label) => {
  let r, d, err;
  try { r = await c.callTool({ name, arguments: args }); } catch (e) { err = String(e); }
  const t = r?.content?.[0]?.text ?? err;
  try { d = JSON.parse(t); } catch { d = t; }
  let ok = r && !r.isError;
  let why = '';
  if (ok && check) { try { const v = check(d); if (v !== true) { ok = false; why = String(v); } } catch (e) { ok = false; why = e.message; } }
  ok ? pass++ : fail++;
  console.log((ok ? 'PASS ' : 'FAIL ') + (label || name) + (ok ? '' : ' :: ' + (why || String(t).slice(0, 300))));
  return d;
};
const s = JSON.stringify;
await call('figma_get_pages', {}, (d) => Array.isArray(d) && d.length > 0 || s(d));
// Preflight: stop at once when writing is not enabled, instead of a cascade of failures.
{
  const tools = (await c.listTools()).tools.map((t) => t.name);
  if (!tools.includes('figma_build_tree')) {
    console.error('Write tools are not loaded: this script starts mcp.mjs with FIGMA_WRITE=1, so check bridge/tools-write.mjs.');
    process.exit(2);
  }
}
const probe = await c.callTool({ name: 'figma_select', arguments: { ids: [] } });
if (probe.isError && /Allow write|paused/i.test(probe.content?.[0]?.text ?? '')) {
  console.error('STOP: ' + probe.content[0].text + '\nTick "Allow write" (and Resume if paused) in the plugin window, then run again.');
  await c.close();
  process.exit(2);
}
const pg = await call('figma_create_page', { name: `Bridge test ${new Date().toTimeString().slice(0, 8)}` }, (d) => !!d.id || s(d));
await call('figma_set_page', { id: pg.id }, (d) => d.id === pg.id || s(d));
await call('figma_list_fonts', { query: 'inter' }, (d) => s(d).includes('Inter') || s(d).slice(0, 200));
await call('figma_load_fonts', { fonts: [{ family: 'Inter', style: 'Regular' }, { family: 'Inter', style: 'Bold' }] }, (d) => (d.loaded || []).length === 2 || s(d));
const col = await call('figma_upsert_variable_collection', { name: 'Bridge Test Tokens', modes: ['Light', 'Dark'] }, (d) => !!d.id || s(d), 'upsert_variable_collection (2nd mode may hit plan limit -> modeErrors)');
await call('figma_upsert_variables', { collection: 'Bridge Test Tokens', variables: [
  { name: 'bt/color/primary', type: 'COLOR', values: { Light: '#F40064', Dark: '#FF5C9A' }, codeSyntax: { ANDROID: 'AppColors.primary' } },
  { name: 'bt/color/onPrimary', type: 'COLOR', values: '#FFFFFF' },
  { name: 'bt/space/md', type: 'FLOAT', values: 12, codeSyntax: { ANDROID: 'Spacing.md' } },
  { name: 'bt/radius/lg', type: 'FLOAT', values: 16 },
  { name: 'bt/color/link', type: 'COLOR', values: { alias: 'bt/color/primary' } },
] }, (d) => d.created.length + d.updated.length === 5 && !d.errors.some((e) => !e.error.startsWith('unknown modes')) || s(d), 'figma_upsert_variables (5 vars incl. alias)');
await call('figma_upsert_variables', { collection: 'Bridge Test Tokens', variables: [{ name: 'bt/space/md', type: 'FLOAT', values: 12 }] }, null, 'upsert_variables again (update, no duplicate)');
await call('figma_upsert_paint_style', { name: 'Bridge Test/Surface', color: '#FAF5FF' }, (d) => !!d.id || s(d));
const ps2 = await call('figma_upsert_paint_style', { name: 'Bridge Test/Surface', color: '#FAF5FE' }, (d) => d.created === false || s(d), 'upsert_paint_style again -> created:false');
await call('figma_upsert_text_style', { name: 'Bridge Test/Body', fontFamily: 'Inter', fontStyle: 'Regular', fontSize: 14, lineHeight: 20 }, (d) => !!d.id || s(d));
await call('figma_upsert_effect_style', { name: 'Bridge Test/Shadow', effects: [{ type: 'DROP_SHADOW', color: '#0000001F', offset: { x: 0, y: 4 }, radius: 12, spread: 0 }] }, (d) => !!d.id || s(d));
const bt = await call('figma_build_tree', { parentId: pg.id, spec: {
  type: 'FRAME', name: 'Card', ref: 'card', x: 0, y: 0, width: 320, layoutMode: 'VERTICAL', paddingLeft: 16, paddingRight: 16, paddingTop: 16, paddingBottom: 16,
  layoutSizingVertical: 'HUG', fillStyle: 'Bridge Test/Surface', effectStyle: 'Bridge Test/Shadow', cornerRadius: 16,
  boundVariables: { itemSpacing: 'bt/space/md', cornerRadius: 'bt/radius/lg' },
  children: [
    { type: 'TEXT', name: 'Title', ref: 'title', characters: 'Hello bridge', fontFamily: 'Inter', fontStyle: 'Bold', fontSize: 20, layoutSizingHorizontal: 'FILL' },
    { type: 'TEXT', name: 'Body', ref: 'body', characters: 'Body text uses a text style.', textStyle: 'Bridge Test/Body', layoutSizingHorizontal: 'FILL' },
    { type: 'FRAME', name: 'Button', ref: 'btn', layoutMode: 'HORIZONTAL', paddingLeft: 24, paddingRight: 24, paddingTop: 12, paddingBottom: 12, cornerRadius: 12,
      primaryAxisAlignItems: 'CENTER', counterAxisAlignItems: 'CENTER', layoutSizingHorizontal: 'FILL', layoutSizingVertical: 'HUG',
      fills: [{ type: 'SOLID', color: '#000000', variable: 'bt/color/primary' }],
      children: [{ type: 'TEXT', name: 'Label', ref: 'label', characters: 'Continue', fontFamily: 'Inter', fontStyle: 'Bold', fontSize: 16, fills: ['#FFFFFF'] }] },
    { type: 'RECTANGLE', name: 'Bar', ref: 'bar', width: 100, height: 8, fills: ['#00000014'], layoutPositioning: 'ABSOLUTE', x: 200, y: 4 },
  ] } }, (d) => (d.errors || []).length === 0 && d.refs?.card && d.refs?.btn ? true : s(d), 'figma_build_tree (auto layout, styles, tokens, absolute child)');
const R = bt.refs || {};
const simp = await call('figma_get_node', { id: R.card, format: 'simplified' }, (d) => {
  const doc = d.document; const btn = doc.children.find((x) => x.name === 'Button');
  const issues = [];
  if (doc.boundVariables?.itemSpacing !== 'bt/space/md') issues.push('itemSpacing token ' + s(doc.boundVariables));
  if (!s(btn.fills).includes('bt/color/primary') && !s(d.globalVars).includes('bt/color/primary')) issues.push('btn fill token');
  if (doc.styleNames?.fill !== 'Bridge Test/Surface') issues.push('fill style ' + s(doc.styleNames));
  if (!s(doc.children.find((x) => x.name === 'Body').styleNames || {}).includes('Bridge Test/Body')) issues.push('text style');
  if (d.tokens?.['bt/space/md']?.codeSyntax?.ANDROID !== 'Spacing.md') issues.push('codeSyntax ' + s(d.tokens?.['bt/space/md']));
  return issues.length ? issues.join('; ') : true;
}, 'read back built card (tokens, styles, codeSyntax)');
await call('figma_update', { id: R.title, props: { characters: 'Hello bridge (updated)' } }, (d) => d.updated?.length === 1 || s(d));
const cl = await call('figma_clone', { id: R.card, x: 400, y: 0 }, (d) => !!d.id || s(d));
const comp = await call('figma_create_component', { id: R.btn }, (d) => !!d.id || s(d));
// second variant from a clone of the component
const comp2c = await call('figma_clone', { id: comp.id, x: 0, y: 400, parentId: pg.id }, (d) => !!d.id || s(d), 'clone component for 2nd variant');
await call('figma_update', { updates: [{ id: comp.id, props: { name: 'State=Default' } }, { id: comp2c.id, props: { name: 'State=Disabled', opacity: 0.4 } }] }, (d) => d.updated?.length === 2 || s(d), 'rename variants');
await call('figma_get_metadata', { id: comp.id, depth: 0 }, (d) => d.name === 'State=Default' || s(d), 'rename really applied');
const set = await call('figma_combine_variants', { ids: [comp.id, comp2c.id], name: 'Bridge Button' }, (d) => (!!d.id && !d.warning) || s(d));
await call('figma_add_component_property', { id: set.id, name: 'Label', type: 'TEXT', defaultValue: 'Continue', bind: [{ id: R.label, field: 'characters' }] }, (d) => d.bound === 1 || s(d));
await call('figma_get_component', { id: set.id }, (d) => (d.variants || []).length === 2 && s(d).includes('Disabled') || s(d).slice(0, 300), 'get_component on new set');
const inst = await call('figma_create_instance', { componentId: comp.id, parentId: pg.id, x: 0, y: 600 }, (d) => !!d.id || s(d));
await call('figma_set_instance_props', { id: inst.id, properties: { State: 'Disabled' } }, null, 'set_instance_props variant');
const props = await call('figma_get_component', { id: inst.id }, (d) => d.variantProperties?.State === 'Disabled' || s(d).slice(0, 300), 'instance now State=Disabled');
const labelKey = Object.keys(props.componentProperties || {}).find((k) => k.startsWith('Label'));
await call('figma_set_instance_props', { id: inst.id, properties: { [labelKey || 'Label']: 'Pay now' } }, null, 'set_instance_props text prop');
const inst2 = await call('figma_create_instance', { componentId: comp.id, parentId: pg.id, x: 200, y: 600 }, (d) => !!d.id || s(d), 'second instance');
await call('figma_copy_instance_overrides', { sourceId: inst.id, targetIds: [inst2.id] }, null);
await call('figma_bind_tokens', { bindings: [{ id: R.bar, property: 'fills[0]', variable: 'bt/color/primary' }, { id: R.bar, property: 'cornerRadius', variable: 'bt/radius/lg' }] }, (d) => d.bound === 2 && !(d.errors || []).length || s(d));
await call('figma_set_annotations', { items: [{ id: R.card, label: 'Bridge test note', categoryLabel: 'Bridge test' }] }, null);
await call('figma_get_annotations', { id: R.card }, (d) => s(d).includes('Bridge test note') || s(d), 'read back annotation');
await call('figma_import_svg', { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#F40064"/></svg>', parentId: pg.id, x: 700, y: 0, name: 'Icon' }, (d) => !!d.id || s(d));
const exp = await call('figma_export_image', { id: R.card, scale: 1 }, (d) => !!d.file || s(d), 'export built card');
const im = await call('figma_import_image', { path: exp.file, parentId: pg.id, x: 800, y: 0, name: 'Imported' }, (d) => !!d.id || s(d));
const ov = await call('figma_reference_overlay', { frameId: cl.id, imagePath: exp.file, opacity: 0.5, mode: 'inside' }, (d) => !!d.id || s(d));
await call('figma_remove_overlay', { frameId: cl.id }, null);
await call('figma_compare_node', { id: R.card, reference: exp.file, scale: 1 }, (d) => d.diffPercent === 0 || s(d), 'compare built card vs its export = 0%');
const b = await call('figma_batch', { ops: [
  { cmd: 'build_tree', args: { parentId: pg.id, spec: { type: 'RECTANGLE', name: 'BatchRect', ref: 'br', x: 0, y: 900, width: 50, height: 50, fills: ['#00FF00'] } } },
  { cmd: 'update', args: { id: '@br', props: { name: 'BatchRect renamed' } } },
  { cmd: 'clone', args: { id: '@br', x: 60, y: 900 } },
] }, (d) => (d.results || []).every((r) => r.ok) || s(d), 'batch with @ref');
const g = await call('figma_group', { ids: [im.id], name: 'Grp' }, (d) => !!d.id || s(d));
await call('figma_ungroup', { id: g.id }, null);
await call('figma_reparent', { id: inst2.id, parentId: cl.id }, null);
await call('figma_delete', { ids: [cl.id] }, (d) => d.deleted?.length === 1 || s(d));
await call('figma_delete', { ids: [pg.id] }, (d) => (d.deleted.length === 0 && d.errors.length === 1) || s(d), 'delete page is refused');
await call('figma_select', { ids: [R.card] }, null);
console.log(`\n${pass} passed, ${fail} failed`);
await c.close();
process.exit(fail ? 1 : 0);

// Terrain (war3map.w3e) codec + edit verification. No map file needed: war3map.w3e buffers are
// built by hand from the documented layout, then parsed, mutated and re-serialized.
// Usage: node scripts/verify_terrain.mjs
import {
  parseW3e,
  writeW3e,
  mutateTerrain,
  summarizeTerrain,
  surfaceHeight,
  worldBounds,
  tileRangeOf,
  readHeightmapGrid,
  applyHeightEdit,
  importHeightmapGrid,
  applyWaterEdit,
  applyTextureEdit,
  assertRoundTrip,
  readTerrain,
  readHeightmap,
  setTerrainHeight,
  importHeightmap,
  setTerrainWater,
  setTerrainTexture,
} from '../dist/terrain.js';

let pass = 0, fail = 0;
const check = (label, cond, detail) => {
  if (cond) { pass++; console.log(`  ✅ ${label}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ❌ ${label}${detail ? ' — ' + detail : ''}`); }
};
const throws = (label, fn, matcher) => {
  try { fn(); check(label, false, 'did not throw'); }
  catch (e) { check(label, matcher.test(e.message), e.message.slice(0, 90)); }
};

// Header: W3E!, version 11, tileset 'A', haveCustomTileset 0, ground tiles Ldrt/Lgrs,
// cliff tile CLdi, cols/rows, centerOffset (0,0).
const header = (cols, rows) => {
  const H = Buffer.alloc(49);
  let o = 0;
  H.write('W3E!', o, 'latin1'); o += 4;
  H.writeInt32LE(11, o); o += 4;
  H.write('A', o, 'latin1'); o += 1;
  H.writeInt32LE(0, o); o += 4;      // haveCustomTileset
  H.writeInt32LE(2, o); o += 4;      // ground tile count
  H.write('Ldrt', o, 'latin1'); o += 4;
  H.write('Lgrs', o, 'latin1'); o += 4;
  H.writeInt32LE(1, o); o += 4;      // cliff tile count
  H.write('CLdi', o, 'latin1'); o += 4;
  H.writeInt32LE(cols, o); o += 4;
  H.writeInt32LE(rows, o); o += 4;
  H.writeFloatLE(0, o); o += 4;
  H.writeFloatLE(0, o); o += 4;
  if (o !== 49) throw new Error(`header should be 49 bytes, got ${o}`);
  return H;
};
const corner = (ground, waterEdge, flags, variation, cliffLayer) => {
  const b = Buffer.alloc(7);
  b.writeInt16LE(ground, 0);
  b.writeUInt16LE(waterEdge, 2);
  b.writeUInt8(flags, 4);
  b.writeUInt8(variation, 5);
  b.writeUInt8(cliffLayer, 6);
  return b;
};
/** Flat map of the given size, every tilepoint at surface Z = 0. */
const flatMap = (cols, rows) =>
  Buffer.concat([header(cols, rows), ...Array.from({ length: cols * rows }, () => corner(8192, 0, 0, 0, 0x02))]);

// Hand-encoded 2x2 sample: one water tile, one map-edge tile, one negative height, one boundary.
const SAMPLE = Buffer.concat([
  header(2, 2),
  corner(8192, 0x2000, 0x41, 0x05, 0x02),  // z=0, water z=0 on, ground tex 1, variation 5
  corner(8592, 0x6000, 0x00, 0x00, 0x12),  // z=100, water z=0 + mapEdge, cliff tex 1
  corner(7992, 0x0000, 0x02, 0xe0, 0x02),  // z=-50, no water, tex 2, cliffVariation 7
  corner(8192, 0x2000, 0x80, 0x00, 0x02),  // z=0, boundary flag
]);

console.log('\n=== CODEC (independent hand-encoded file) ===');
const t0 = parseW3e(SAMPLE);
check('magic/version/tileset', t0.version === 11 && t0.tileset === 'A', `v${t0.version} tileset=${t0.tileset}`);
check('tile lists', t0.groundTilesets.join(',') === 'Ldrt,Lgrs' && t0.cliffTilesets[0] === 'CLdi');
check('dimensions', t0.cols === 2 && t0.rows === 2);
check('ground height decoded', surfaceHeight(t0.corners[0][0]) === 0 && surfaceHeight(t0.corners[0][1]) === 100, `[0][0]=${surfaceHeight(t0.corners[0][0])} [0][1]=${surfaceHeight(t0.corners[0][1])}`);
check('negative height decoded', surfaceHeight(t0.corners[1][0]) === -50);
check('water level + flag', t0.corners[0][0].water === 1 && t0.corners[0][0].waterHeight === 0);
check('map edge bit', t0.corners[0][1].mapEdge === 1 && t0.corners[0][0].mapEdge === 0);
check('texture nibble + flags', t0.corners[0][0].groundTexture === 1 && t0.corners[1][1].boundary === 1);
check('variation split', t0.corners[1][0].cliffVariation === 7 && t0.corners[1][0].groundVariation === 0);
check('cliff texture + layer nibble', t0.corners[0][1].cliffTexture === 1 && t0.corners[0][1].layerHeight === 2);
check('write() reproduces the file byte-for-byte', writeW3e(t0).equals(SAMPLE), `${writeW3e(t0).length} bytes`);

console.log('\n=== TRAILING BYTES (unknown future data preserved) ===');
const withTail = Buffer.concat([SAMPLE, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
check('trailing bytes survive round-trip', writeW3e(parseW3e(withTail)).equals(withTail));
throws('bad magic rejected', () => parseW3e(Buffer.from('NOPE0000', 'latin1')), /missing W3E! magic/);
throws('truncated file rejected', () => parseW3e(SAMPLE.subarray(0, 40)), /premature end of file/);

console.log('\n=== COORDINATES ===');
const bounds = worldBounds(t0);
check('2x2 map spans -64..64', bounds.left === -64 && bounds.right === 64 && bounds.bottom === -64 && bounds.top === 64, JSON.stringify(bounds));
const clamped = tileRangeOf(t0, { left: -99999, right: 99999, bottom: -99999, top: 99999 });
check('rect outside the map clamps to the whole grid', clamped.fromCol === 0 && clamped.toCol === 1 && clamped.fromRow === 0 && clamped.toRow === 1);
const sliver = tileRangeOf(t0, { left: 10, right: 12, bottom: 10, top: 12 });
check('sub-tile rect snaps to one tilepoint', sliver.fromCol === sliver.toCol && sliver.fromRow === sliver.toRow, JSON.stringify(sliver));
const nine = parseW3e(flatMap(9, 9));
const nineBounds = worldBounds(nine);
check('9x9 map spans -512..512', nineBounds.left === -512 && nineBounds.right === 512, JSON.stringify(nineBounds));
check('world rect maps to tile indices', JSON.stringify(tileRangeOf(nine, { left: -256, right: 256, bottom: -256, top: 256 })) === JSON.stringify({ fromCol: 2, toCol: 6, fromRow: 2, toRow: 6 }), JSON.stringify(tileRangeOf(nine, { left: -256, right: 256, bottom: -256, top: 256 })));

console.log('\n=== SUMMARY (flat map reports 0, not a bogus range) ===');
const flatSum = summarizeTerrain(parseW3e(flatMap(4, 4)));
check('flat terrain heightRange is 0..0', flatSum.heightRange.min === 0 && flatSum.heightRange.max === 0, JSON.stringify(flatSum.heightRange));
const sum = summarizeTerrain(t0);
check('sample summary ranges -50..100', sum.heightRange.min === -50 && sum.heightRange.max === 100, JSON.stringify(sum.heightRange));
check('summary reports worldBounds + cliffLayers', !!sum.worldBounds && sum.cliffLayers.includes(2));
check('summary counts water tilepoints', sum.water.tilepoints === 1 && sum.water.heightRange.min === 0, JSON.stringify(sum.water));

console.log('\n=== HEIGHT EDITS ===');
const whole = { left: -512, right: 512, bottom: -512, top: 512 };
const e1 = parseW3e(flatMap(9, 9));
applyHeightEdit(e1, { rect: { left: -256, right: 256, bottom: -256, top: 256 }, height: 300 });
check('set absolute height inside the rect', surfaceHeight(e1.corners[4][4]) === 300, `got ${surfaceHeight(e1.corners[4][4])}`);
check('outside the rect untouched', surfaceHeight(e1.corners[0][0]) === 0);
check('edited file round-trips', writeW3e(parseW3e(writeW3e(e1))).equals(writeW3e(e1)));

const e2 = parseW3e(flatMap(9, 9));
applyHeightEdit(e2, { delta: -100 });
check('delta lowers every tile', surfaceHeight(e2.corners[0][0]) === -100 && surfaceHeight(e2.corners[8][8]) === -100);

const e3 = parseW3e(flatMap(9, 9));
const rep = applyHeightEdit(e3, { rect: whole, height: 400, falloff: 0.6 });
const center = surfaceHeight(e3.corners[4][4]);
const edge = surfaceHeight(e3.corners[0][4]);
check('falloff: center reaches the target, edge barely moves', center === 400 && edge === 0, `center=${center} edge=${edge}`);
check('edit reports before/after range', rep.heightRange.before.max === 0 && rep.heightRange.after.max === 400, JSON.stringify(rep.heightRange));
check('edit reports the touched world bounds', rep.worldBounds.left === -512 && rep.worldBounds.right === 512);

const e4 = parseW3e(flatMap(9, 9));
applyHeightEdit(e4, { rect: { left: -128, right: 128, bottom: -128, top: 128 }, height: 500 });
const spiky = surfaceHeight(e4.corners[4][4]);
applyHeightEdit(e4, { smooth: 2 });
check('smoothing alone reshapes the peak', surfaceHeight(e4.corners[4][4]) < spiky && surfaceHeight(e4.corners[4][4]) > 0, `${spiky} -> ${surfaceHeight(e4.corners[4][4])}`);

const e5 = parseW3e(flatMap(9, 9));
applyHeightEdit(e5, { layerHeight: 3, height: 384 });
check('cliff layer stored and surface solved', e5.corners[0][0].layerHeight === 3 && surfaceHeight(e5.corners[0][0]) === 384, `layer=${e5.corners[0][0].layerHeight} z=${surfaceHeight(e5.corners[0][0])}`);
check('cliff layer round-trips', writeW3e(parseW3e(writeW3e(e5))).equals(writeW3e(e5)));
const e6 = parseW3e(flatMap(9, 9));
applyHeightEdit(e6, { layerHeight: 4 });
check('layer-only edit keeps the flat ground surface but raises the cliff tier', surfaceHeight(e6.corners[0][0]) === 2 * 128, `got ${surfaceHeight(e6.corners[0][0])}`);

throws('no-op edit rejected', () => applyHeightEdit(parseW3e(SAMPLE), {}), /Nothing to change/);
throws('height + delta rejected', () => applyHeightEdit(parseW3e(SAMPLE), { height: 1, delta: 2 }), /not both/);
throws('layerHeight out of range rejected', () => applyHeightEdit(parseW3e(SAMPLE), { layerHeight: 99 }), /0-15/);
const e7 = parseW3e(flatMap(9, 9));
applyHeightEdit(e7, { height: 999999 });
check('absurd height clamps to MAX_Z', surfaceHeight(e7.corners[0][0]) === 4096, `got ${surfaceHeight(e7.corners[0][0])}`);

console.log('\n=== HEIGHTMAP IMPORT (bilinear resample) ===');
const i1 = parseW3e(flatMap(9, 9));
const imp = importHeightmapGrid(i1, { heights: [[0, 0, 0], [200, 200, 200]], rect: whole });
check('grid rows map bottom->top', surfaceHeight(i1.corners[0][0]) === 0 && surfaceHeight(i1.corners[8][8]) === 200, `${surfaceHeight(i1.corners[0][0])} .. ${surfaceHeight(i1.corners[8][8])}`);
check('bilinear gives the middle ~100', Math.abs(surfaceHeight(i1.corners[4][0]) - 100) <= 25, `mid=${surfaceHeight(i1.corners[4][0])}`);
check('import reports source + target size', imp.source.cols === 3 && imp.tiles.toCol === 8, `${imp.source.cols}x${imp.source.rows}`);
check('imported terrain round-trips', writeW3e(parseW3e(writeW3e(i1))).equals(writeW3e(i1)));

const i2 = parseW3e(flatMap(9, 9));
applyHeightEdit(i2, { height: 50 });
importHeightmapGrid(i2, { heights: [[100]], mode: 'add' });
check('single-value grid + add mode offsets terrain', surfaceHeight(i2.corners[0][0]) === 150, `got ${surfaceHeight(i2.corners[0][0])}`);
const i3 = parseW3e(flatMap(9, 9));
importHeightmapGrid(i3, { heights: [[100]], mode: 'replace', rect: { left: 0, right: 128, bottom: 0, top: 128 } });
check('import respects the rect', surfaceHeight(i3.corners[4][4]) === 100 && surfaceHeight(i3.corners[0][0]) === 0, `${surfaceHeight(i3.corners[4][4])} / ${surfaceHeight(i3.corners[0][0])}`);
throws('empty heights rejected', () => importHeightmapGrid(parseW3e(SAMPLE), { heights: [] }), /non-empty/);
throws('non-numeric height rejected', () => importHeightmapGrid(parseW3e(SAMPLE), { heights: [['x']] }), /non-numeric/);
throws('bad mode rejected', () => importHeightmapGrid(parseW3e(SAMPLE), { heights: [[1]], mode: 'multiply' }), /replace.*add/);

console.log('\n=== WATER ===');
const w1 = parseW3e(SAMPLE);
const we = applyWaterEdit(w1, { rect: { left: -64, right: 64, bottom: -64, top: 64 }, level: -20 });
check('water enabled at level', w1.corners[1][0].water === 1 && w1.corners[1][0].waterHeight === -20, `z=${w1.corners[1][0].waterHeight}`);
check('water edit counts changed tiles', we.changedTiles === 4, `${we.changedTiles}`);
check('water level survives round-trip', writeW3e(parseW3e(writeW3e(w1))).equals(writeW3e(w1)));
const w2 = parseW3e(SAMPLE);
const wc = applyWaterEdit(w2, { enabled: false });
check('water cleared (flag and level)', w2.corners[0][0].water === 0 && w2.corners[0][0].waterHeight === null, `changed=${wc.changedTiles}`);
check('cleared water round-trips', writeW3e(parseW3e(writeW3e(w2))).equals(writeW3e(w2)));
throws('enabling water without a level rejected', () => applyWaterEdit(parseW3e(SAMPLE), {}), /Pass level/);
const w3 = parseW3e(SAMPLE);
applyWaterEdit(w3, { level: 99999 });
check('absurd water level clamps into the 14-bit field', w3.corners[0][0].waterHeight === 2047.75, `got ${w3.corners[0][0].waterHeight}`);
const w4 = parseW3e(flatMap(9, 9));
applyWaterEdit(w4, { rect: { left: -128, right: 128, bottom: -128, top: 128 }, level: -32 });
check('water confined to the rect', w4.corners[4][4].water === 1 && w4.corners[0][0].water === 0);

console.log('\n=== TEXTURES ===');
const x1 = parseW3e(SAMPLE);
const tex = applyTextureEdit(x1, { rect: { left: -64, right: 64, bottom: -64, top: 64 }, groundTile: 'Lgrs', cliffTile: 0, groundVariation: 31 });
check('tile resolved by 4-char code', tex.groundTile.index === 1 && tex.groundTile.code === 'Lgrs');
check('texture applied to every tile', x1.corners[0][0].groundTexture === 1 && x1.corners[1][1].groundTexture === 1);
check('cliff tile resolved by index', x1.corners[0][0].cliffTexture === 0);
check('variation stored', x1.corners[0][0].groundVariation === 31);
check('painted terrain round-trips', writeW3e(parseW3e(writeW3e(x1))).equals(writeW3e(x1)));
const x2 = parseW3e(SAMPLE);
applyTextureEdit(x2, { groundTile: 'Ldrt', groundVariation: 40 });
check('variation >31 clamps to 31', x2.corners[0][0].groundVariation === 31);
const x3 = parseW3e(flatMap(9, 9));
applyTextureEdit(x3, { rect: { left: -128, right: 128, bottom: -128, top: 128 }, groundTile: 1 });
check('texture confined to the rect', x3.corners[4][4].groundTexture === 1 && x3.corners[0][0].groundTexture === 0);
throws('unknown tile code lists the options', () => applyTextureEdit(parseW3e(SAMPLE), { groundTile: 'ZZZZ' }), /Ldrt, Lgrs/);
throws('tile index out of range rejected', () => applyTextureEdit(parseW3e(SAMPLE), { cliffTile: 9 }), /out of range/);
throws('empty texture edit rejected', () => applyTextureEdit(parseW3e(SAMPLE), {}), /Nothing to change/);

console.log('\n=== HEIGHTMAP READ ===');
const big2 = parseW3e(flatMap(9, 9));
const hm = readHeightmapGrid(big2);
check('grid shape matches map, stride 1', hm.heights.length === 9 && hm.heights[0].length === 9 && hm.stride === 1);
check('grid carries world bounds', hm.worldBounds.left === -512 && hm.worldBounds.top === 512);
check('grid reports water as null off-water', hm.water[0][0] === null);
const hmStride = readHeightmapGrid(big2, { stride: 2 });
check('stride shrinks the grid', hmStride.heights.length === 5 && hmStride.stride === 2, `${hmStride.heights.length} rows`);
const hmRect = readHeightmapGrid(big2, { rect: { left: -256, right: 256, bottom: -256, top: 256 } });
check('grid honours the rect', hmRect.heights.length === 5 && hmRect.worldBounds.left === -256, JSON.stringify(hmRect.worldBounds));

console.log('\n=== SAFETY GATE ===');
const tampered = Buffer.from(SAMPLE);
tampered.writeInt32LE(3, 33); // cols=3 while only 2x2 corners of data exist
throws('parse failure refuses to write', () => mutateTerrain(tampered, () => {}), /round-trip self-check failed|premature end/);
// A file that parses fine but cannot be re-serialized identically: a NaN carrying a payload.
const nanPayload = Buffer.from(SAMPLE);
nanPayload.writeUInt32LE(0x7fc00001, 41); // centerOffset.x = NaN with a non-canonical payload
throws('byte-compare gate rejects any divergence', () => assertRoundTrip(SAMPLE, nanPayload), /round-trip self-check failed/);
check('gate message pinpoints the first differing byte', (() => {
  try { assertRoundTrip(SAMPLE, nanPayload); return false; } catch (e) { return /byte 41,/.test(e.message); }
})());
check('gate accepts an identical buffer', (() => { try { assertRoundTrip(SAMPLE, Buffer.from(SAMPLE)); return true; } catch { return false; } })());
check('mutateTerrain passes real files through the gate', (() => { try { mutateTerrain(SAMPLE, () => {}); return true; } catch { return false; } })());

console.log('\n=== MAP-LEVEL TOOLS (fake archive) ===');
const fakeMap = (buf) => {
  let data = Buffer.from(buf);
  return {
    get(name) { return name === 'war3map.w3e' ? { bytes: () => new Uint8Array(data) } : null; },
    set(name, ab) { if (name === 'war3map.w3e') data = Buffer.from(ab); },
    dump: () => data,
  };
};
const m = fakeMap(flatMap(9, 9));
const r1 = setTerrainHeight(m, { height: 256 });
check('set_terrain_height writes the archive', r1.heightRange.after.max === 256 && m.dump().length === flatMap(9, 9).length);
check('archive still parses after write', surfaceHeight(parseW3e(m.dump()).corners[0][0]) === 256);
check('read_terrain on the fake map', readTerrain(m).heightRange.max === 256);
check('read_heightmap on the fake map', readHeightmap(m).heights[0][0] === 256);
importHeightmap(m, { heights: [[500]] });
check('import_heightmap through the archive', readTerrain(m).heightRange.min === 500 && readTerrain(m).heightRange.max === 500);
setTerrainWater(m, { level: 100 });
check('set_terrain_water through the archive', readHeightmap(m).water[0][0] === 100);
setTerrainTexture(m, { groundTile: 'Lgrs' });
check('set_terrain_texture through the archive', parseW3e(m.dump()).corners[0][0].groundTexture === 1);
throws('missing w3e reports clearly', () => readTerrain({ get: () => null, set() {} }), /not found in archive/);

console.log(`\n${fail === 0 ? '✅ ALL PASS' : '❌ FAILURES'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

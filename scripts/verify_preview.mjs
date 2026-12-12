// 验证 preview/city-terrain.html 里的地形生成核心（与页面同一份代码，抽出来跑）。
// Usage: node scripts/verify_preview.mjs
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../preview/city-terrain.html', import.meta.url), 'utf8');
const START = '// ===================== TERRAIN-CORE-START =====================';
const END = '// ===================== TERRAIN-CORE-END =====================';
const a = html.indexOf(START), b = html.indexOf(END);
if (a === -1 || b === -1) throw new Error('terrain core markers not found in the HTML');
const coreSrc = html.slice(a + START.length, b);
// new Function 只用于执行本仓库里的这个 HTML 中自带的生成核心（本地受信文件），
// 目的正是"测页面里那同一份代码"，不接收任何外部输入。
const TerrainCore = new Function(`${coreSrc}; return TerrainCore;`)();

const dataRaw = html.match(/<script id="city-data" type="application\/json">([\s\S]*?)<\/script>/);
if (!dataRaw) throw new Error('embedded city data not found');
const CITIES = JSON.parse(dataRaw[1]);

let pass = 0, fail = 0;
const check = (label, cond, detail) => {
  if (cond) { pass++; console.log(`  ✅ ${label}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ❌ ${label}${detail ? ' — ' + detail : ''}`); }
};
const byId = (id) => CITIES.find((c) => c.id === id);

console.log('\n=== DATA ===');
check('embedded table has cities', CITIES.length >= 50, `${CITIES.length} entries`);
check('every entry has the fields the core reads', CITIES.every((c) =>
  c.id && c.name && c.archetype && Number.isFinite(c.reliefM) && Number.isFinite(c.radiusKm) && Array.isArray(c.entries)));

console.log('\n=== SHAPE / TYPE INVARIANTS (all cities, 96 格) ===');
const all = CITIES.map((c) => TerrainCore.buildTerrain(c, { size: 96 }));
check('grid is 96x96 floats', all.every((t) => t.heights.length === 96 * 96 && t.heights instanceof Float32Array));
check('no NaN / Infinity in any grid', all.every((t) => t.heights.every((v) => Number.isFinite(v))));
check('heights within the w3e int16-able range', all.every((t) => t.maxZ <= 4096 && t.minZ >= -2048), `global min ${Math.min(...all.map((t) => t.minZ))}, max ${Math.max(...all.map((t) => t.maxZ))}`);
check('water mask only where height is below the level', all.every((t) => {
  for (let i = 0; i < t.heights.length; i++) if (t.water[i] && !(t.heights[i] < t.waterLevel)) return false;
  return true;
}));
check('markers = city + entries + hills', CITIES.every((c, i) => all[i].markers.length === 1 + (c.entries?.length || 0) + (c.hills?.length || 0)));

console.log('\n=== DETERMINISM ===');
const a1 = TerrainCore.buildTerrain(byId('changsha'), { size: 96 });
const a2 = TerrainCore.buildTerrain(byId('changsha'), { size: 96 });
check('same input -> identical grid', a1.heights.every((v, i) => v === a2.heights[i]));
const a3 = TerrainCore.buildTerrain(byId('changsha'), { size: 96, seedOffset: 1 });
check('seedOffset changes the terrain', a3.heights.some((v, i) => v !== a1.heights[i]));
const a4 = TerrainCore.buildTerrain(byId('changsha'), { size: 96, exaggeration: 1 });
check('exaggeration scales the relief', a4.maxZ < a1.maxZ, `1x max ${Math.round(a4.maxZ)} vs 2.5x max ${Math.round(a1.maxZ)}`);

console.log('\n=== 长沙：湘江 + 岳麓山 ===');
const cs = TerrainCore.buildTerrain(byId('changsha'), { size: 96 });
const centerRow = Math.floor(cs.rows / 2);
const centerCol = Math.floor(cs.cols / 2);
const waterCols = [];
for (let col = 0; col < cs.cols; col++) if (cs.water[centerRow * cs.cols + col]) waterCols.push(col);
check('river crosses the center row', waterCols.length > 0, `water cols: ${waterCols.join(',')}`);
check('river is west of the city', waterCols.length > 0 && Math.max(...waterCols) < centerCol, `max col ${Math.max(...waterCols)} < city ${centerCol}`);
check('river does not cut through the city pad', !cs.water[centerRow * cs.cols + centerCol]);
const hill = cs.markers.find((m) => m.kind === 'hill');
const hillCol = Math.round(centerCol + hill.x / 128);
const hillH = cs.heights[centerRow * cs.cols + hillCol];
check('岳麓山 stands above the city', hillH > cs.heights[centerRow * cs.cols + centerCol] + 100, `hill ${Math.round(hillH)} vs city ${Math.round(cs.heights[centerRow * cs.cols + centerCol])}`);
check('hill is beyond the river (west)', hillCol < Math.min(...waterCols), `hill col ${hillCol}, river ${Math.min(...waterCols)}`);
check('river is a few tiles wide, not the whole map', cs.waterTiles > 40 && cs.waterTiles < cs.cols * cs.rows * 0.35, `${cs.waterTiles} water tiles (${(cs.waterTiles / (cs.cols * cs.rows) * 100).toFixed(1)}%)`);
const c0 = waterCols[0] ?? centerCol;
check('water level sits above the bed', cs.heights[centerRow * cs.cols + c0] < cs.levels[centerRow * cs.cols + c0], `bed ${Math.round(cs.heights[centerRow * cs.cols + c0])} < level ${Math.round(cs.levels[centerRow * cs.cols + c0])}`);

console.log('\n=== 沿海：广陵要有海 ===');
const gl = TerrainCore.buildTerrain(byId('guangling'), { size: 96 });
check('coastal city floods one side', gl.waterTiles > cs.waterTiles, `${gl.waterTiles} vs 长沙 ${cs.waterTiles}`);
check('coastal water level sits at 0', gl.waterLevel === 0);

console.log('\n=== 山地：上党高差应明显大于平原 ===');
const sd = TerrainCore.buildTerrain(byId('shangdang'), { size: 96 });
const xc = TerrainCore.buildTerrain(byId('xuchang'), { size: 96 });
check('mountain relief > plain relief', (sd.maxZ - sd.minZ) > (xc.maxZ - xc.minZ) * 2, `${Math.round(sd.maxZ - sd.minZ)} vs ${Math.round(xc.maxZ - xc.minZ)}`);

console.log('\n=== 关隘小图 ===');
const jg = TerrainCore.buildTerrain(byId('jiange'), { size: 64 });
check('pass uses the smaller frame', jg.cols === 64 && jg.span === 63 * 128, `${jg.span} units`);
check('pass has no water when the record has no river', jg.waterTiles === 0, `${jg.waterTiles}`);

console.log('\n=== HEIGHTMAP EXPORT ===');
const g = TerrainCore.heightmapGrid(cs, 33);
check('downsampled to <=33 columns', g.heights[0].length <= 33 && g.heights.length <= 33, `${g.heights[0].length}x${g.heights.length}, stride ${g.stride}`);
check('rows are uniform length', g.heights.every((r) => r.length === g.heights[0].length));
check('export rows go south -> north (row 0 = bottom)', g.heights[0][0] === cs.heights[0]);
check('values are the same numbers as the grid', g.heights.every((r, ri) => r.every((v, ci) => v === cs.heights[ri * g.stride * cs.cols + ci * g.stride])));

console.log(`\n${fail === 0 ? '✅ ALL PASS' : '❌ FAILURES'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

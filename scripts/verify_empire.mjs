// 验证 data/empire.json（全国图数据）与 preview/empire-map.html 的一致性。
// Usage: node scripts/verify_empire.mjs
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const root = new URL('..', import.meta.url);
const read = (rel) => JSON.parse(readFileSync(new URL(rel, root), 'utf8'));
const EMPIRE = read('data/empire.json');
const TABLE = read('data/cities.json');
const CITIES = TABLE.cities;
const html = readFileSync(new URL('preview/empire-map.html', root), 'utf8');

let pass = 0, fail = 0;
const check = (label, cond, detail) => {
  if (cond) { pass++; console.log(`  ✅ ${label}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  ❌ ${label}${detail ? ' — ' + detail : ''}`); }
};
const ids = new Set(CITIES.map((c) => c.id));

console.log('\n=== 引用完整性 ===');
const dangling = EMPIRE.links.flatMap((l) => [l.a, l.b]).filter((id) => !ids.has(id));
check('links 两端都是已知城池', dangling.length === 0, dangling.join(',') || `${EMPIRE.links.length} links`);
const badSeats = EMPIRE.provinces.map((p) => p.seat).filter((s) => !ids.has(s));
check('每个州的治所都存在', badSeats.length === 0, badSeats.join(',') || `${EMPIRE.provinces.length} provinces`);
const badFac = CITIES.filter((c) => !EMPIRE.factions[c.faction]);
check('每座城的势力都已定义', badFac.length === 0, badFac.map((c) => c.id).join(','));
const badProvFac = EMPIRE.provinces.filter((p) => !EMPIRE.factions[p.faction]);
check('每个州的势力都已定义', badProvFac.length === 0, badProvFac.map((p) => p.id).join(','));

console.log('\n=== 通路图 ===');
const key = (l) => [l.a, l.b].sort().join('|');
const seen = new Set();
const dup = EMPIRE.links.filter((l) => { const k = key(l); const d = seen.has(k); seen.add(k); return d; });
check('没有重复通路', dup.length === 0, dup.map(key).join(',') || `${seen.size} unique`);
check('没有自环', EMPIRE.links.every((l) => l.a !== l.b));
const KINDS = new Set(['road', 'river', 'mountain', 'contested']);
const badKind = EMPIRE.links.filter((l) => !KINDS.has(l.kind));
check('通路类型都在已知集合内', badKind.length === 0, badKind.map((l) => l.kind).join(','));

const adj = new Map();
for (const l of EMPIRE.links) {
  if (!adj.has(l.a)) adj.set(l.a, []);
  if (!adj.has(l.b)) adj.set(l.b, []);
  adj.get(l.a).push(l.b); adj.get(l.b).push(l.a);
}
const isolated = CITIES.filter((c) => !adj.has(c.id));
check('没有孤立城池', isolated.length === 0, isolated.map((c) => c.name).join(','));

const q = ['luoyang']; const vis = new Set(q);
while (q.length) for (const n of adj.get(q.pop()) || []) if (!vis.has(n)) { vis.add(n); q.push(n); }
check('全图连通（从洛阳可达全部）', vis.size === CITIES.length, `${vis.size}/${CITIES.length}`);

console.log('\n=== 地理合理性 ===');
// 通路长度：按经纬度估算公里数，过长说明连了不该连的两座城
const RAD = Math.PI / 180;
const distKm = (a, b) => {
  const dx = (a.lon - b.lon) * Math.cos(((a.lat + b.lat) / 2) * RAD) * 111;
  const dy = (a.lat - b.lat) * 111;
  return Math.hypot(dx, dy);
};
const byId = new Map(CITIES.map((c) => [c.id, c]));
const lens = EMPIRE.links.map((l) => ({ l, km: distKm(byId.get(l.a), byId.get(l.b)) }));
const longest = lens.slice().sort((x, y) => y.km - x.km)[0];
check('最长通路不超过 900 km', longest.km < 900, `${byId.get(longest.l.a).name}→${byId.get(longest.l.b).name} ${Math.round(longest.km)} km`);
const avg = lens.reduce((s, x) => s + x.km, 0) / lens.length;
check('平均通路长度在 100–400 km', avg > 100 && avg < 400, `${Math.round(avg)} km`);

const P = EMPIRE._projection;
const inBox = (lon, lat) => lon >= P.lonRange[0] && lon <= P.lonRange[1] && lat >= P.latRange[0] && lat <= P.latRange[1];
const outCity = CITIES.filter((c) => !inBox(c.lon, c.lat));
check('所有城池落在投影范围内', outCity.length === 0, outCity.map((c) => c.name).join(','));
const geo = [...EMPIRE.coast, ...EMPIRE.rivers, ...EMPIRE.lakes, ...EMPIRE.ranges];
const outPt = geo.filter((g) => g.points.some(([lon, lat]) => !inBox(lon, lat)));
check('所有山河折线落在投影范围内', outPt.length === 0, outPt.map((g) => g.name).join(','));
check('每条折线至少两点', geo.every((g) => g.points.length >= 2));
check('折线坐标都是数字对', geo.every((g) => g.points.every((p) => p.length === 2 && p.every(Number.isFinite))));

// 三国分野：蜀在秦岭以南西侧，吴在长江以南东侧
const shu = CITIES.filter((c) => c.faction === 'shu');
check('蜀汉诸城都在东经 110.5 以西', shu.every((c) => c.lon < 110.5), shu.map((c) => c.name).join(','));
const wu = CITIES.filter((c) => c.faction === 'wu');
check('东吴诸城都在北纬 32.1 以南', wu.every((c) => c.lat < 32.1), wu.filter((c) => c.lat >= 32.1).map((c) => c.name).join(',') || `${wu.length} 城`);
check('蜀吴交界只有永安—江陵一条', EMPIRE.links.filter((l) => {
  const A = byId.get(l.a), B = byId.get(l.b);
  return (A.faction === 'shu' && B.faction === 'wu') || (A.faction === 'wu' && B.faction === 'shu');
}).length === 1);

// 黄河走北道：三国时不应穿过江苏入海
const hy = EMPIRE.rivers.find((r) => r.id === 'huanghe');
const mouth = hy.points[hy.points.length - 1];
check('黄河自河北入海（北道，非夺淮）', mouth[1] > 37.5, `入海口 ${mouth[0]}, ${mouth[1]}`);
check('黄河不南下江苏', hy.points.every(([lon, lat]) => !(lon > 117 && lat < 35)));

console.log('\n=== 生成的页面 ===');
check('页面已嵌入数据（无 fetch）', !html.includes('fetch('), `${(html.length / 1024).toFixed(1)} KB`);
const embEmpire = JSON.parse(html.match(/<script id="empire-data" type="application\/json">([\s\S]*?)<\/script>/)[1]);
const embCities = JSON.parse(html.match(/<script id="city-data" type="application\/json">([\s\S]*?)<\/script>/)[1]);
check('页面内的通路数与数据表一致', embEmpire.links.length === EMPIRE.links.length, `${embEmpire.links.length}`);
check('页面内的城池数与数据表一致', embCities.length === CITIES.length, `${embCities.length}`);
check('页面内每座城都带势力', embCities.every((c) => EMPIRE.factions[c.faction]));
check('占位符已全部替换', !html.includes('__EMPIRE__') && !html.includes('__CITIES__'));

console.log('\n=== 页面绘制（无头执行页面脚本，替代截图） ===');
// 取出页面最后一个 <script> 里的 IIFE，喂一套最小 DOM/Canvas 桩后直接求值。
// 这样测的是页面自己那份绘制代码，而不是另写一份渲染逻辑。
const pageScript = html.match(/<script>\s*(\(\(\) => \{[\s\S]*?\}\)\(\);)\s*<\/script>/)[1];
const ops = [];
const ctx = {
  fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', globalAlpha: 1,
  lineCap: 'butt', lineJoin: 'miter',
  fillRect: (...a) => ops.push(['fillRect', ...a]),
  beginPath: () => ops.push(['beginPath']),
  closePath: () => ops.push(['closePath']),
  moveTo: (x, y) => ops.push(['moveTo', x, y]),
  lineTo: (x, y) => ops.push(['lineTo', x, y]),
  arc: (x, y, r) => ops.push(['arc', x, y, r]),
  fill: () => ops.push(['fill']),
  stroke: () => ops.push(['stroke']),
  save() {}, restore() {},
  setLineDash: (d) => ops.push(['setLineDash', d.join(',')]),
  fillText: (t, x, y) => ops.push(['fillText', t, x, y]),
  strokeText() {},
};
const els = new Map();
let nOpt = 0;
const mk = (id, extra) => {
  const e = {
    id, innerHTML: '', textContent: '', value: '', checked: true, label: '', children: [], _h: {},
    width: 1320, height: 1000,
    appendChild(c) { this.children.push(c); },
    addEventListener(t, fn) { this._h[t] = fn; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 1320, height: 1000 }; },
    getContext: () => ctx,
    ...extra,
  };
  els.set(id, e);
  return e;
};
mk('map');
mk('empire-data', { textContent: html.match(/<script id="empire-data" type="application\/json">([\s\S]*?)<\/script>/)[1] });
mk('city-data', { textContent: html.match(/<script id="city-data" type="application\/json">([\s\S]*?)<\/script>/)[1] });
for (const id of ['detail', 'neighbors', 'clist', 'legend', 'counts', 'legend2', 'find', 'reset', 'f-faction',
  't-links', 't-rivers', 't-ranges', 't-names', 't-passes']) mk(id);
const documentStub = {
  getElementById: (id) => els.get(id) || null,
  createElement: () => mk('opt-' + (nOpt++)),
  body: mk('body'),
};
const gcs = () => ({ getPropertyValue: () => '#c8a04a' });

let thrown = null;
try { runInNewContext(pageScript, { document: documentStub, getComputedStyle: gcs }); }
catch (e) { thrown = e; }
check('页面脚本执行无异常', !thrown, thrown ? thrown.message : `${ops.length} 次绘制调用`);

// 与页面同一套投影算法，独立算一遍期望像素
const COS = Math.cos(P.latRef * Math.PI / 180);
const W = 1320, H = 1000, PAD = 34;
const spanX = (P.lonRange[1] - P.lonRange[0]) * COS;
const spanY = P.latRange[1] - P.latRange[0];
const S = Math.min((W - PAD * 2) / spanX, (H - PAD * 2) / spanY);
const px = (lon) => (W - spanX * S) / 2 + (lon - P.lonRange[0]) * COS * S;
const py = (lat) => (H - spanY * S) / 2 + (P.latRange[1] - lat) * S;
const near = (a, b, eps = 0.01) => Math.abs(a - b) < eps;

check('画布铺满底色', ops.some((o) => o[0] === 'fillRect' && o[1] === 0 && o[2] === 0 && o[3] === W && o[4] === H));
const arcs = ops.filter((o) => o[0] === 'arc');
const circles = CITIES.filter((c) => c.type !== 'pass');
const offCircle = circles.filter((c) => !arcs.some((a) => near(a[1], px(c.lon)) && near(a[2], py(c.lat))));
check('城池圆点都画在投影位置', arcs.length === circles.length && offCircle.length === 0,
  `${arcs.length}/${circles.length}` + (offCircle.length ? ' 偏移：' + offCircle.map((c) => c.name).join(',') : ''));
const moves = ops.filter((o) => o[0] === 'moveTo');
const passes = CITIES.filter((c) => c.type === 'pass');
const offPass = passes.filter((c) => !moves.some((m) => near(m[1], px(c.lon)) && near(m[2], py(c.lat) - 4.4)));
check('关隘菱形都画在投影位置', offPass.length === 0, offPass.map((c) => c.name).join(',') || `${passes.length} 关`);

// 比例尺：500 km 应为 500/111*S 像素（横向 1 度 = 111·cos(lat) km，乘 COS 后与像素比例抵消）
const barAt = ops.findIndex((o) => o[0] === 'moveTo' && near(o[1], PAD) && near(o[2], H - PAD));
const barEnd = barAt >= 0 ? ops.slice(barAt).find((o) => o[0] === 'lineTo' && near(o[2], H - PAD)) : null;
const barPx = barEnd ? barEnd[1] - PAD : NaN;
check('比例尺 500 km 长度正确', near(barPx, (500 / 111) * S, 0.6),
  `${barPx.toFixed(1)} px，应为 ${((500 / 111) * S).toFixed(1)} px`);

const texts = ops.filter((o) => o[0] === 'fillText').map((o) => o[1]);
check('59 座城的名字全部标注', CITIES.every((c) => texts.includes(c.name)) && texts.includes('500 km'));

// 侧栏与交互
const lastDraw = () => ops.slice(ops.map((o) => o[0]).lastIndexOf('fillRect'));
check('图例与计数已填充', els.get('legend').innerHTML.includes('魏') && els.get('counts').innerHTML.includes('通路'));

els.get('find')._h.input({ target: { value: 'luoyang' } });
const d1 = els.get('detail').innerHTML;
check('输入城名可选中并给出详情', d1.includes('洛阳') && d1.includes('魏'), d1.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40));
check('相邻通路按城列出', (els.get('neighbors').innerHTML.match(/<li>/g) || []).length >= 4);

const chengdu = CITIES.find((c) => c.id === 'chengdu');
els.get('map')._h.click({ clientX: px(chengdu.lon), clientY: py(chengdu.lat) });
check('点击地图可选中城池', els.get('detail').innerHTML.includes('成都'));

els.get('f-faction')._h.change({ target: { value: 'wu' } });
const wuDraw = lastDraw();
check('势力筛选只画该势力城池', wuDraw.filter((o) => o[0] === 'arc').length === wu.length,
  `${wuDraw.filter((o) => o[0] === 'arc').length}/${wu.length}`);

els.get('reset')._h.click();
const rd = lastDraw();
check('重置恢复全部城池与提示', rd.filter((o) => o[0] === 'arc').length === circles.length && els.get('detail').innerHTML.includes('提示'),
  `${rd.filter((o) => o[0] === 'arc').length}/${circles.length}`);

console.log(`\n${fail === 0 ? '✅ ALL PASS' : '❌ FAILURES'}: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

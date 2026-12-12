// 把 data/*.json 嵌进预览页模板，生成 preview/*.html（单文件、可直接双击打开）。
// 改了数据表或模板后重跑：node scripts/build_preview.mjs
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('..', import.meta.url);
const read = (rel) => JSON.parse(readFileSync(new URL(rel, root), 'utf8'));

const table = read('data/cities.json');
if (!Array.isArray(table.cities) || table.cities.length === 0) {
  throw new Error('data/cities.json has no cities array');
}
const empire = read('data/empire.json');
for (const key of ['provinces', 'coast', 'rivers', 'lakes', 'ranges', 'links']) {
  if (!Array.isArray(empire[key]) || empire[key].length === 0) {
    throw new Error(`data/empire.json has no ${key}`);
  }
}

// 城池表按页面需要的字段裁剪，避免把说明文字也塞进页面
const CITY_FIELDS = ['id', 'name', 'modern', 'lon', 'lat', 'type', 'archetype', 'reliefM', 'radiusKm', 'river', 'hills', 'sea', 'entries', 'seed', 'faction'];
const slimCity = (c) => {
  const o = {};
  for (const k of CITY_FIELDS) if (c[k] !== undefined) o[k] = c[k];
  return o;
};
const cities = table.cities.map(slimCity);

// 全国图不需要每城的单图生成参数，去掉以缩小体积
const EMPIRE_CITY_FIELDS = ['id', 'name', 'modern', 'lon', 'lat', 'type', 'archetype', 'reliefM', 'faction'];
const empireCities = table.cities.map((c) => {
  const o = {};
  for (const k of EMPIRE_CITY_FIELDS) if (c[k] !== undefined) o[k] = c[k];
  return o;
});
const empireSlim = {
  _projection: empire._projection,
  factions: empire.factions,
  provinces: empire.provinces,
  coast: empire.coast,
  rivers: empire.rivers,
  lakes: empire.lakes,
  ranges: empire.ranges,
  links: empire.links,
};

// 城池表里不存在的 link 端点会让页面画出断线，这里直接拦下来
const ids = new Set(table.cities.map((c) => c.id));
const dangling = empire.links.flatMap((l) => [l.a, l.b]).filter((id) => !ids.has(id));
if (dangling.length) {
  throw new Error(`data/empire.json links reference unknown cities: ${[...new Set(dangling)].join(', ')}`);
}

/** 用模板 + 占位符生成单文件页面。 */
function build(tplName, outName, slots) {
  const tpl = readFileSync(new URL(`preview/${tplName}`, root), 'utf8');
  let html = tpl;
  for (const [token, value] of Object.entries(slots)) {
    if (!html.includes(token)) throw new Error(`${tplName} is missing the ${token} placeholder`);
    html = html.replace(token, JSON.stringify(value));
  }
  writeFileSync(new URL(`preview/${outName}`, root), html);
  return html.length;
}

const a = build('city-terrain.template.html', 'city-terrain.html', { __CITIES__: cities });
console.log(`preview/city-terrain.html written: ${cities.length} cities, ${(a / 1024).toFixed(1)} KB`);

const b = build('empire-map.template.html', 'empire-map.html', {
  __EMPIRE__: empireSlim,
  __CITIES__: empireCities,
});
console.log(`preview/empire-map.html written: ${empireCities.length} cities, ${empire.links.length} links, ${(b / 1024).toFixed(1)} KB`);

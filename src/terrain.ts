/**
 * war3map.w3e — the terrain/environment file: tilepoint grid with ground & cliff heights,
 * textures, water and flags.
 *
 * WHY A NATIVE CODEC: mdx-m3-viewer parses w3e fine, but its `save()` is wrong for the water
 * field (`waterHeight * 512 + 8192 + this.mapEdge << 14` — the shift applies to the whole sum,
 * and `mapEdge` is stored as 0x4000, not 1), so a load→save round-trip corrupts water heights
 * and edge flags. We therefore parse/serialize the file ourselves and keep every corner's
 * fields as the exact integers stored on disk. That makes write-back byte-exact, and every
 * mutation goes through `mutateTerrain()`, which proves the round-trip before touching anything.
 *
 * Layout (little-endian):
 *   char[4]  "W3E!"
 *   int32    version            // 10 (RoC) / 11 (TFT+) / 12+ (Reforged)
 *   char[1]  tileset
 *   int32    haveCustomTileset
 *   int32    groundTilesetCount, then char[4] × count
 *   int32    cliffTilesetCount,  then char[4] × count
 *   int32[2] mapSize            // cols, rows (tilepoint counts)
 *   float[2] centerOffset
 *   corners: rows × cols × 7 bytes
 *     int16 groundHeight     // world Z = (raw - 0x2000) / 4
 *     int16 waterAndEdge     // bits 0-13 water Z ((raw - 0x2000) / 4), bit 14 mapEdge
 *     uint8 flags            // bits 0-3 groundTexture | 4 ramp | 5 blight | 6 water | 7 boundary
 *     uint8 variation        // bits 0-4 groundVariation | 5-7 cliffVariation
 *     uint8 cliffAndLayer    // bits 0-3 layerHeight | 4-7 cliffTexture
 *
 * The surface Z the game renders is groundHeight + (layerHeight - 2) * 128: layerHeight 2 is
 * base ground, higher values raise a cliff tier on top of the ground height.
 */
import type { War3Map } from './map.js';

const MAGIC = 'W3E!';
const CORNER_BYTES = 7;
const RAW_BASE = 0x2000; // stored height bias
const HEIGHT_SCALE = 4; // stored units per world unit
const LAYER_STEP = 128; // world Z per cliff layer
const BASE_LAYER = 2; // layerHeight of normal ground

/** Sensible world-Z limits for a Warcraft III map (keeps raw values inside int16). */
export const MIN_Z = -2048;
export const MAX_Z = 4096;

export interface TerrainCorner {
  /** Raw int16 ground height; see surfaceHeight() for world units. */
  groundHeight: number;
  /** Water Z as world units, or null when the tile has no water level stored. */
  waterHeight: number | null;
  mapEdge: number; // 0 | 1
  ramp: number; // 0 | 1
  blight: number; // 0 | 1
  water: number; // 0 | 1 — water rendering on this tile
  boundary: number; // 0 | 1
  groundTexture: number; // index into groundTilesets
  groundVariation: number; // 0-31
  cliffVariation: number; // 0-7
  cliffTexture: number; // index into cliffTilesets
  layerHeight: number; // 0-15; 2 = base ground
}

export interface Terrain {
  version: number;
  tileset: string;
  haveCustomTileset: number;
  groundTilesets: string[];
  cliffTilesets: string[];
  cols: number;
  rows: number;
  centerOffset: [number, number];
  corners: TerrainCorner[][];
  /** Bytes after the last corner (kept verbatim so the round-trip stays exact). */
  trailing: Buffer;
}

/** World-space rectangle, in the same coordinates used for units/cameras. */
export interface WorldRect {
  left: number;
  right: number;
  bottom: number;
  top: number;
}

/** Inclusive tilepoint index range. */
export interface TileRange {
  fromCol: number;
  toCol: number;
  fromRow: number;
  toRow: number;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

// ---------------------------------------------------------------------------------------------
// Binary reader / writer
// ---------------------------------------------------------------------------------------------

class Reader {
  o = 0;
  constructor(private b: Buffer) {}
  private need(n: number): void {
    if (this.o + n > this.b.length) {
      throw new Error(`w3e: premature end of file at offset ${this.o} (need ${n} bytes)`);
    }
  }
  i32(): number {
    this.need(4);
    const v = this.b.readInt32LE(this.o);
    this.o += 4;
    return v;
  }
  u16(): number {
    this.need(2);
    const v = this.b.readUInt16LE(this.o);
    this.o += 2;
    return v;
  }
  u8(): number {
    this.need(1);
    const v = this.b[this.o];
    this.o += 1;
    return v;
  }
  f32(): number {
    this.need(4);
    const v = this.b.readFloatLE(this.o);
    this.o += 4;
    return v;
  }
  ascii(n: number): string {
    this.need(n);
    const v = this.b.toString('latin1', this.o, this.o + n);
    this.o += n;
    return v;
  }
  rest(): Buffer {
    const v = this.b.subarray(this.o);
    this.o = this.b.length;
    return Buffer.from(v);
  }
}

export function parseW3e(bytes: Uint8Array): Terrain {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const r = new Reader(b);
  if (b.length < 4 || b.toString('latin1', 0, 4) !== MAGIC) {
    throw new Error('w3e: missing W3E! magic — not a war3map.w3e file');
  }
  r.o = 4;
  const version = r.i32();
  const tileset = r.ascii(1);
  const haveCustomTileset = r.i32();
  const groundTilesets: string[] = [];
  for (let i = 0, n = r.i32(); i < n; i++) groundTilesets.push(r.ascii(4));
  const cliffTilesets: string[] = [];
  for (let i = 0, n = r.i32(); i < n; i++) cliffTilesets.push(r.ascii(4));
  const cols = r.i32();
  const rows = r.i32();
  if (cols <= 0 || rows <= 0 || cols > 4096 || rows > 4096) {
    throw new Error(`w3e: implausible map size ${cols}x${rows}`);
  }
  const centerOffset: [number, number] = [r.f32(), r.f32()];

  const corners: TerrainCorner[][] = [];
  for (let row = 0; row < rows; row++) {
    const line: TerrainCorner[] = [];
    for (let col = 0; col < cols; col++) {
      const ground = r.u16();
      const waterEdge = r.u16();
      const flags = r.u8();
      const variation = r.u8();
      const cliffLayer = r.u8();
      line.push({
        groundHeight: ground > 0x7fff ? ground - 0x10000 : ground,
        waterHeight: (waterEdge & 0x3fff) === 0 ? null : ((waterEdge & 0x3fff) - RAW_BASE) / HEIGHT_SCALE,
        mapEdge: (waterEdge & 0x4000) >> 14,
        groundTexture: flags & 0x0f,
        ramp: (flags & 0x10) >> 4,
        blight: (flags & 0x20) >> 5,
        water: (flags & 0x40) >> 6,
        boundary: (flags & 0x80) >> 7,
        groundVariation: variation & 0x1f,
        cliffVariation: (variation & 0xe0) >> 5,
        layerHeight: cliffLayer & 0x0f,
        cliffTexture: (cliffLayer & 0xf0) >> 4,
      });
    }
    corners.push(line);
  }
  return { version, tileset, haveCustomTileset, groundTilesets, cliffTilesets, cols, rows, centerOffset, corners, trailing: r.rest() };
}

export function writeW3e(t: Terrain): Buffer {
  if (t.corners.length !== t.rows || t.corners.some((r) => r.length !== t.cols)) {
    throw new Error(
      `w3e: corner grid does not match map size ${t.cols}x${t.rows} ` +
        `(${t.corners.length} rows, first row has ${t.corners[0]?.length ?? 0})`,
    );
  }
  const size =
    4 + 4 + 1 + 4 +
    4 + t.groundTilesets.length * 4 +
    4 + t.cliffTilesets.length * 4 +
    8 + 8 +
    t.cols * t.rows * CORNER_BYTES +
    t.trailing.length;
  const b = Buffer.alloc(size);
  let o = 0;
  const str = (s: string) => { o += b.write(s, o, 'latin1'); };
  b.write(MAGIC, o, 'latin1'); o += 4;
  b.writeInt32LE(t.version, o); o += 4;
  str(t.tileset);
  b.writeInt32LE(t.haveCustomTileset, o); o += 4;
  b.writeInt32LE(t.groundTilesets.length, o); o += 4;
  for (const g of t.groundTilesets) str(g);
  b.writeInt32LE(t.cliffTilesets.length, o); o += 4;
  for (const c of t.cliffTilesets) str(c);
  b.writeInt32LE(t.cols, o); o += 4;
  b.writeInt32LE(t.rows, o); o += 4;
  b.writeFloatLE(t.centerOffset[0], o); o += 4;
  b.writeFloatLE(t.centerOffset[1], o); o += 4;
  for (const row of t.corners) {
    for (const c of row) {
      b.writeInt16LE(c.groundHeight, o); o += 2;
      const waterRaw = c.waterHeight === null ? 0 : clamp(Math.round(c.waterHeight * HEIGHT_SCALE + RAW_BASE), 0, 0x3fff);
      b.writeUInt16LE((waterRaw & 0x3fff) | (c.mapEdge ? 0x4000 : 0), o); o += 2;
      b.writeUInt8(
        (c.groundTexture & 0x0f) |
          ((c.ramp & 1) << 4) |
          ((c.blight & 1) << 5) |
          ((c.water & 1) << 6) |
          ((c.boundary & 1) << 7),
        o,
      ); o += 1;
      b.writeUInt8((c.groundVariation & 0x1f) | ((c.cliffVariation & 7) << 5), o); o += 1;
      b.writeUInt8((c.layerHeight & 0x0f) | ((c.cliffTexture & 0x0f) << 4), o); o += 1;
    }
  }
  t.trailing.copy(b, o); o += t.trailing.length;
  return b;
}

function firstDiff(a: Buffer, b: Buffer): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

/** Refuse when a re-serialized file does not match the original bytes. Exported so the gate
 *  itself can be exercised directly (and so other codecs can reuse the message). */
export function assertRoundTrip(original: Buffer, rebuilt: Buffer): void {
  if (rebuilt.equals(original)) return;
  const at = firstDiff(original, rebuilt);
  throw new Error(
    `Refusing to edit war3map.w3e: the round-trip self-check failed (first difference at byte ` +
      `${at}, ${original.length} vs ${rebuilt.length} bytes). Editing without an exact round-trip ` +
      'could corrupt the terrain, so this map is treated as read-only. Please report this map ' +
      'so the codec can be extended.',
  );
}

/** Parse, PROVE the serializer reproduces this exact file, then mutate and re-serialize.
 *  A map whose terrain we cannot reproduce byte-for-byte is treated as read-only, so an
 *  unparsed variant can never be corrupted. */
export function mutateTerrain(bytes: Uint8Array, mutate: (terrain: Terrain) => void): Buffer {
  const original = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const terrain = parseW3e(original);
  assertRoundTrip(original, writeW3e(terrain));
  mutate(terrain);
  return writeW3e(terrain);
}

// ---------------------------------------------------------------------------------------------
// Coordinates
// ---------------------------------------------------------------------------------------------

/** World Z of a tilepoint's rendered surface (ground height + cliff layer). */
export function surfaceHeight(c: TerrainCorner): number {
  return (c.groundHeight - RAW_BASE) / HEIGHT_SCALE + (c.layerHeight - BASE_LAYER) * LAYER_STEP;
}

/** Set the surface Z, keeping the tile's cliff layer and solving the ground height. */
export function setSurfaceHeight(c: TerrainCorner, z: number): void {
  const target = clamp(z, MIN_Z, MAX_Z);
  const raw = Math.round((target - (c.layerHeight - BASE_LAYER) * LAYER_STEP) * HEIGHT_SCALE + RAW_BASE);
  c.groundHeight = clamp(raw, -0x8000, 0x7fff);
}

/** World X of tilepoint `col` (tilepoints are 128 units apart, centered on the map). */
export function tileWorldX(t: Terrain, col: number): number {
  return (col - (t.cols - 1) / 2) * 128 + t.centerOffset[0];
}

/** World Y of tilepoint `row`. */
export function tileWorldY(t: Terrain, row: number): number {
  return (row - (t.rows - 1) / 2) * 128 + t.centerOffset[1];
}

/** The world rectangle the terrain covers. */
export function worldBounds(t: Terrain): WorldRect {
  return {
    left: tileWorldX(t, 0),
    right: tileWorldX(t, t.cols - 1),
    bottom: tileWorldY(t, 0),
    top: tileWorldY(t, t.rows - 1),
  };
}

/** Tilepoint range covered by a world rect (clamped to the map, never empty). */
export function tileRangeOf(t: Terrain, rect?: WorldRect): TileRange {
  const bounds = worldBounds(t);
  const left = clamp(rect?.left ?? bounds.left, bounds.left, bounds.right);
  const right = clamp(rect?.right ?? bounds.right, bounds.left, bounds.right);
  const bottom = clamp(rect?.bottom ?? bounds.bottom, bounds.bottom, bounds.top);
  const top = clamp(rect?.top ?? bounds.top, bounds.bottom, bounds.top);
  const colOf = (x: number) => (x - t.centerOffset[0]) / 128 + (t.cols - 1) / 2;
  const rowOf = (y: number) => (y - t.centerOffset[1]) / 128 + (t.rows - 1) / 2;
  const lo = (v: number, max: number) => clamp(Math.ceil(v), 0, max);
  const hi = (v: number, max: number) => clamp(Math.floor(v), 0, max);
  let fromCol = lo(colOf(Math.min(left, right)), t.cols - 1);
  let toCol = hi(colOf(Math.max(left, right)), t.cols - 1);
  let fromRow = lo(rowOf(Math.min(bottom, top)), t.rows - 1);
  let toRow = hi(rowOf(Math.max(bottom, top)), t.rows - 1);
  // A sliver thinner than one tile: snap to the nearest tilepoint instead of returning nothing.
  if (toCol < fromCol) fromCol = toCol = clamp(Math.round(colOf(left)), 0, t.cols - 1);
  if (toRow < fromRow) fromRow = toRow = clamp(Math.round(rowOf(bottom)), 0, t.rows - 1);
  return { fromCol, toCol, fromRow, toRow };
}

/** World rect actually covered by a tile range (what the caller really touched). */
export function rangeWorldBounds(t: Terrain, r: TileRange): WorldRect {
  return {
    left: tileWorldX(t, r.fromCol),
    right: tileWorldX(t, r.toCol),
    bottom: tileWorldY(t, r.fromRow),
    top: tileWorldY(t, r.toRow),
  };
}

// ---------------------------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------------------------

/** Height/water summary used by wc3_read_terrain and the overview. */
export function summarizeTerrain(t: Terrain): object {
  let minH = Infinity;
  let maxH = -Infinity;
  let minWater = Infinity;
  let maxWater = -Infinity;
  let waterTiles = 0;
  let layers = new Set<number>();
  for (const row of t.corners) {
    for (const c of row) {
      const h = surfaceHeight(c);
      if (h < minH) minH = h;
      if (h > maxH) maxH = h;
      layers.add(c.layerHeight);
      if (c.water) {
        waterTiles++;
        const w = c.waterHeight ?? 0;
        if (w < minWater) minWater = w;
        if (w > maxWater) maxWater = w;
      }
    }
  }
  return {
    version: t.version,
    tileset: t.tileset,
    groundTilesets: t.groundTilesets,
    cliffTilesets: t.cliffTilesets,
    tilepoints: { cols: t.cols, rows: t.rows },
    // Playable terrain spans (cols-1)*128 world units (tilepoints are 128 apart).
    worldSize: { width: (t.cols - 1) * 128, height: (t.rows - 1) * 128 },
    worldBounds: worldBounds(t),
    centerOffset: [t.centerOffset[0], t.centerOffset[1]],
    heightRange: { min: Math.round(minH), max: Math.round(maxH) },
    cliffLayers: [...layers].sort((a, b) => a - b),
    water: {
      tilepoints: waterTiles,
      heightRange: waterTiles ? { min: Math.round(minWater), max: Math.round(maxWater) } : null,
    },
  };
}

export interface HeightmapOptions {
  rect?: WorldRect;
  /** Sample every N tilepoints (default: chosen so no side exceeds 64 samples). */
  stride?: number;
}

/** Sample the terrain into a world-Z grid, for inspection or to feed a diff back in. */
export function readHeightmapGrid(t: Terrain, opts: HeightmapOptions = {}): object {
  const range = tileRangeOf(t, opts.rect);
  const spanCols = range.toCol - range.fromCol;
  const spanRows = range.toRow - range.fromRow;
  const stride = opts.stride && opts.stride > 0
    ? Math.floor(opts.stride)
    : Math.max(1, Math.ceil(Math.max(spanCols, spanRows) / 64));
  const heights: number[][] = [];
  const water: (number | null)[][] = [];
  for (let row = range.fromRow; row <= range.toRow; row += stride) {
    const hRow: number[] = [];
    const wRow: (number | null)[] = [];
    for (let col = range.fromCol; col <= range.toCol; col += stride) {
      const c = t.corners[row][col];
      hRow.push(Math.round(surfaceHeight(c) * 4) / 4);
      wRow.push(c.water ? c.waterHeight : null);
    }
    heights.push(hRow);
    water.push(wRow);
  }
  return {
    cols: t.cols,
    rows: t.rows,
    stride,
    tiles: range,
    worldBounds: rangeWorldBounds(t, range),
    heights,
    water,
    note:
      'heights[row][col] are surface Z in world units (0.25 resolution), sampled every `stride` ' +
      'tilepoints starting at tiles.fromCol/fromRow. Tiles are 128 world units apart.',
  };
}

// ---------------------------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------------------------

export interface TerrainEditSpec {
  rect?: WorldRect;
  /** Absolute surface Z to bring the area to. */
  height?: number;
  /** Relative change added to the current surface Z. */
  delta?: number;
  /** Taper the edit to zero over this fraction (0-1) of the region, measured from its edge. */
  falloff?: number;
  /** Box-blur passes applied after the edit, to soften stair-stepping. */
  smooth?: number;
  /** Cliff layer for the area (0-15; 2 = base ground, higher raises a cliff tier). */
  layerHeight?: number;
}

function forEachInRange(
  t: Terrain,
  r: TileRange,
  fn: (c: TerrainCorner, col: number, row: number) => void,
): void {
  for (let row = r.fromRow; row <= r.toRow; row++) {
    for (let col = r.fromCol; col <= r.toCol; col++) fn(t.corners[row][col], col, row);
  }
}

function rangeExtent(t: Terrain, r: TileRange): { min: number; max: number; tiles: number } {
  let min = Infinity;
  let max = -Infinity;
  forEachInRange(t, r, (c) => {
    const h = surfaceHeight(c);
    if (h < min) min = h;
    if (h > max) max = h;
  });
  return { min, max, tiles: (r.toCol - r.fromCol + 1) * (r.toRow - r.fromRow + 1) };
}

/** Smoothstep taper factor for tile (col,row) inside a range: 1 in the middle, 0 at the border. */
function falloffFactor(r: TileRange, col: number, row: number, falloff: number): number {
  if (falloff <= 0) return 1;
  const spanCols = Math.max(1, r.toCol - r.fromCol);
  const spanRows = Math.max(1, r.toRow - r.fromRow);
  const nx = (col - r.fromCol) / spanCols;
  const ny = (row - r.fromRow) / spanRows;
  const d = Math.min(nx, 1 - nx, ny, 1 - ny); // 0 at the border, 0.5 at the center
  const f = clamp(d / (falloff / 2), 0, 1);
  return f * f * (3 - 2 * f);
}

/** Box-blur the surface heights of a range in place (3x3, clamped at the region edge). */
function smoothRange(t: Terrain, r: TileRange, passes: number): void {
  for (let p = 0; p < passes; p++) {
    const src: number[][] = [];
    for (let row = r.fromRow; row <= r.toRow; row++) {
      const line: number[] = [];
      for (let col = r.fromCol; col <= r.toCol; col++) line.push(surfaceHeight(t.corners[row][col]));
      src.push(line);
    }
    const rows = src.length;
    const cols = src[0].length;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        let sum = 0;
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const yy = y + dy;
            const xx = x + dx;
            if (yy < 0 || yy >= rows || xx < 0 || xx >= cols) continue;
            sum += src[yy][xx];
            n++;
          }
        }
        setSurfaceHeight(t.corners[r.fromRow + y][r.fromCol + x], sum / n);
      }
    }
  }
}

/** Apply a constant height / delta / cliff layer over a region. */
export function applyHeightEdit(t: Terrain, spec: TerrainEditSpec): object {
  if (spec.height === undefined && spec.delta === undefined && spec.layerHeight === undefined && !spec.smooth) {
    throw new Error('Nothing to change — pass height, delta, layerHeight, or smooth.');
  }
  if (spec.height !== undefined && spec.delta !== undefined) {
    throw new Error('Pass either height (absolute) or delta (relative), not both.');
  }
  const range = tileRangeOf(t, spec.rect);
  const before = rangeExtent(t, range);

  if (spec.layerHeight !== undefined) {
    const layer = Math.round(spec.layerHeight);
    if (layer < 0 || layer > 15) throw new Error(`layerHeight must be 0-15, got ${spec.layerHeight}`);
    forEachInRange(t, range, (c) => { c.layerHeight = layer; });
  }

  const falloff = spec.falloff ?? 0;
  if (spec.height !== undefined || spec.delta !== undefined) {
    forEachInRange(t, range, (c, col, row) => {
      const f = falloffFactor(range, col, row, falloff);
      if (f === 0) return;
      const cur = surfaceHeight(c);
      const target = spec.height !== undefined ? cur + (spec.height - cur) * f : cur + (spec.delta ?? 0) * f;
      setSurfaceHeight(c, target);
    });
  }
  if (spec.smooth && spec.smooth > 0) smoothRange(t, range, Math.floor(spec.smooth));

  const after = rangeExtent(t, range);
  return {
    tiles: range,
    worldBounds: rangeWorldBounds(t, range),
    heightRange: { before: { min: Math.round(before.min), max: Math.round(before.max) }, after: { min: Math.round(after.min), max: Math.round(after.max) } },
  };
}

export interface HeightmapImportSpec {
  /** Rows of surface Z values (row 0 = bottom of the map). Not all rows need be equal length. */
  heights: number[][];
  rect?: WorldRect;
  mode?: 'replace' | 'add';
  smooth?: number;
}

/** Stamp a (possibly different-sized) height grid onto the terrain with bilinear sampling. */
export function importHeightmapGrid(t: Terrain, spec: HeightmapImportSpec): object {
  const src = spec.heights;
  if (!Array.isArray(src) || src.length === 0) throw new Error('heights must be a non-empty array of rows');
  const srcRows = src.length;
  const srcCols = Math.max(...src.map((r) => (Array.isArray(r) ? r.length : 0)));
  if (srcCols === 0) throw new Error('heights rows are empty');
  for (const row of src) {
    for (const v of row) {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`heights contains a non-numeric value: ${String(v)}`);
    }
  }

  const range = tileRangeOf(t, spec.rect);
  const mode = spec.mode ?? 'replace';
  if (mode !== 'replace' && mode !== 'add') throw new Error(`mode must be "replace" or "add", got "${mode}"`);
  const before = rangeExtent(t, range);

  const sample = (u: number, v: number): number => {
    // u,v are 0..1 across the grid; clamp so the last row/column is reachable.
    const y = clamp(v, 0, 1) * (srcRows - 1);
    const x = clamp(u, 0, 1) * (srcCols - 1);
    const y0 = Math.floor(y);
    const x0 = Math.floor(x);
    const y1 = Math.min(srcRows - 1, y0 + 1);
    const x1 = Math.min(srcCols - 1, x0 + 1);
    const fy = y - y0;
    const fx = x - x0;
    const at = (r: number, c: number) => {
      const row = src[r];
      return typeof row[c] === 'number' ? row[c] : row[row.length - 1];
    };
    const top = at(y0, x0) * (1 - fx) + at(y0, x1) * fx;
    const bottom = at(y1, x0) * (1 - fx) + at(y1, x1) * fx;
    return top * (1 - fy) + bottom * fy;
  };

  const spanCols = Math.max(1, range.toCol - range.fromCol);
  const spanRows = Math.max(1, range.toRow - range.fromRow);
  forEachInRange(t, range, (c, col, row) => {
    const z = sample((col - range.fromCol) / spanCols, (row - range.fromRow) / spanRows);
    if (!Number.isFinite(z)) return;
    setSurfaceHeight(c, mode === 'replace' ? z : surfaceHeight(c) + z);
  });
  if (spec.smooth && spec.smooth > 0) smoothRange(t, range, Math.floor(spec.smooth));

  const after = rangeExtent(t, range);
  return {
    source: { cols: srcCols, rows: srcRows },
    tiles: range,
    worldBounds: rangeWorldBounds(t, range),
    mode,
    heightRange: { before: { min: Math.round(before.min), max: Math.round(before.max) }, after: { min: Math.round(after.min), max: Math.round(after.max) } },
  };
}

export interface WaterEditSpec {
  rect?: WorldRect;
  /** Water Z in world units. Required when enabling water. */
  level?: number;
  /** Default true. false clears the water flag over the region. */
  enabled?: boolean;
}

export function applyWaterEdit(t: Terrain, spec: WaterEditSpec): object {
  const enabled = spec.enabled !== false;
  if (enabled && spec.level === undefined) {
    throw new Error('Pass level (water Z in world units) when enabling water, or enabled:false to clear it.');
  }
  const range = tileRangeOf(t, spec.rect);
  // Quantize to the 1/4-unit grid and clamp into the 14-bit field, then back to world Z.
  const level =
    spec.level === undefined
      ? undefined
      : (clamp(Math.round(spec.level * HEIGHT_SCALE + RAW_BASE), 0, 0x3fff) - RAW_BASE) / HEIGHT_SCALE;
  let changed = 0;
  forEachInRange(t, range, (c) => {
    if (!enabled) {
      if (c.water || c.waterHeight !== null) changed++;
      c.water = 0;
      c.waterHeight = null;
      return;
    }
    if (!c.water || c.waterHeight !== level) changed++;
    c.water = 1;
    c.waterHeight = level as number;
  });
  return {
    tiles: range,
    worldBounds: rangeWorldBounds(t, range),
    water: enabled ? { level } : 'cleared',
    changedTiles: changed,
  };
}

export interface TextureEditSpec {
  rect?: WorldRect;
  /** Ground tile: a 4-char code from groundTilesets, or a numeric index. */
  groundTile?: string | number;
  /** Cliff tile: a 4-char code from cliffTilesets, or a numeric index. */
  cliffTile?: string | number;
  groundVariation?: number;
  cliffVariation?: number;
}

function resolveTile(list: string[], value: string | number, label: string): number {
  if (typeof value === 'number') {
    const idx = Math.round(value);
    if (idx < 0 || idx >= list.length) {
      throw new Error(`${label} index ${value} out of range — this map has ${list.length}: ${list.map((t, i) => `${i}=${t}`).join(', ') || '(none)'}`);
    }
    return idx;
  }
  const idx = list.indexOf(value);
  if (idx === -1) {
    throw new Error(
      `${label} "${value}" is not in this map's tile list (${list.join(', ') || 'empty'}). ` +
        'Add the tile in the World Editor first, or use one of the listed codes.',
    );
  }
  return idx;
}

export function applyTextureEdit(t: Terrain, spec: TextureEditSpec): object {
  if (spec.groundTile === undefined && spec.cliffTile === undefined && spec.groundVariation === undefined && spec.cliffVariation === undefined) {
    throw new Error('Nothing to change — pass groundTile, cliffTile, groundVariation, or cliffVariation.');
  }
  const ground = spec.groundTile === undefined ? undefined : resolveTile(t.groundTilesets, spec.groundTile, 'groundTile');
  const cliff = spec.cliffTile === undefined ? undefined : resolveTile(t.cliffTilesets, spec.cliffTile, 'cliffTile');
  const range = tileRangeOf(t, spec.rect);

  forEachInRange(t, range, (c) => {
    if (ground !== undefined) c.groundTexture = ground;
    if (cliff !== undefined) c.cliffTexture = cliff;
    if (spec.groundVariation !== undefined) c.groundVariation = clamp(Math.round(spec.groundVariation), 0, 31);
    if (spec.cliffVariation !== undefined) c.cliffVariation = clamp(Math.round(spec.cliffVariation), 0, 7);
  });

  return {
    tiles: range,
    worldBounds: rangeWorldBounds(t, range),
    groundTile: ground === undefined ? undefined : { index: ground, code: t.groundTilesets[ground] },
    cliffTile: cliff === undefined ? undefined : { index: cliff, code: t.cliffTilesets[cliff] },
  };
}

// ---------------------------------------------------------------------------------------------
// Map-level wrappers (read → gate → mutate → write into the archive)
// ---------------------------------------------------------------------------------------------

const TERRAIN_FILE = 'war3map.w3e';

function readTerrainBytes(map: War3Map): Buffer {
  const file = map.get(TERRAIN_FILE);
  if (!file) throw new Error(`${TERRAIN_FILE} not found in archive — this map has no terrain data.`);
  return Buffer.from(file.bytes());
}

export function readTerrain(map: War3Map): object {
  const bytes = readTerrainBytes(map);
  return summarizeTerrain(parseW3e(bytes));
}

export function readHeightmap(map: War3Map, opts: HeightmapOptions = {}): object {
  return readHeightmapGrid(parseW3e(readTerrainBytes(map)), opts);
}

function saveTerrain(map: War3Map, mutate: (t: Terrain) => unknown): unknown {
  let result: unknown;
  const out = mutateTerrain(readTerrainBytes(map), (t) => { result = mutate(t); });
  map.set(TERRAIN_FILE, out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer);
  return result;
}

export function setTerrainHeight(map: War3Map, spec: TerrainEditSpec): object {
  return saveTerrain(map, (t) => applyHeightEdit(t, spec)) as object;
}

export function importHeightmap(map: War3Map, spec: HeightmapImportSpec): object {
  return saveTerrain(map, (t) => importHeightmapGrid(t, spec)) as object;
}

export function setTerrainWater(map: War3Map, spec: WaterEditSpec): object {
  return saveTerrain(map, (t) => applyWaterEdit(t, spec)) as object;
}

export function setTerrainTexture(map: War3Map, spec: TextureEditSpec): object {
  return saveTerrain(map, (t) => applyTextureEdit(t, spec)) as object;
}

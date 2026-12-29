// Run with node --experimental-strip-types --test scripts/ppi-scale.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  colorFor,
  isPpiDbzPalette,
  paletteStops,
  PPI_DBZ_PALETTE,
  PPI_DBZ_PALETTES,
  PPI_DBZ_SCALE,
  PPI_NEXRAD_PALETTE,
} from '../src/data.ts';

test('PPI reflectivity saturates at 0 and 45 dBZ and matches each legend bin', () => {
  assert.deepEqual(PPI_DBZ_SCALE, { min: 0, max: 45 });
  for (const palette of [PPI_DBZ_PALETTE, PPI_NEXRAD_PALETTE]) {
    assert.equal(isPpiDbzPalette(palette), true);
    const stops = paletteStops(palette, 0, 45, 45);
    assert.equal(stops.length, 10);
    for (const value of [-30, 0, 4.99, 5, 10, 15, 20, 25, 30, 35, 40, 44.99, 45, 75]) {
      const index = Math.max(0, Math.min(9, Math.floor(value / 5)));
      assert.equal(colorFor(value, 0, 45, palette, 45), stops[index].color);
    }
  }
});

test('custom PPI bounds use the same endpoint colors independently of 45 dBZ', () => {
  for (const palette of [PPI_DBZ_PALETTES.ylorrd.colors, PPI_DBZ_PALETTES.nexrad.colors]) {
    for (const [min, max] of [
      [-15, 30],
      [10, 70],
      [50, 80],
    ]) {
      const color = (v) => colorFor(v, min, max, palette, 45);
      assert.equal(color(min - 10), palette[0]);
      assert.equal(color(max), palette.at(-1));
      assert.equal(color(max + 10), color(max));
      assert.notEqual(color(max - 0.01), color(max));
    }
  }
});

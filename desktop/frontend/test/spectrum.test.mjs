import assert from "node:assert/strict";
import test from "node:test";

import {
  paintSpectrum, SPECTRUM_H, SPECTRUM_LEVELS, spectrumAutoGain, spectrumLevel, spectrumLut, SpectrumTiles, tileStart,
} from "../src/editor/lib/spectrum.ts";

const tile = (start, duration, cols, at = () => 0) => {
  const gray = new Uint8Array(cols * SPECTRUM_H);
  for (let i = 0; i < gray.length; i++) gray[i] = at(i % cols);
  return { start, duration, cols, gray };
};
const put = (tiles, level, t) => tiles.load(level, t.start, async () => t, async x => x);

test("缩放越大用越短的图块，每个设备像素至少一列", () => {
  for (const px of [0.2, 5, 46, 92, 140, 400]) {
    assert.ok(4096 / SPECTRUM_LEVELS[spectrumLevel(px)] >= px, `${px}px/s`);
  }
  assert.equal(SPECTRUM_LEVELS[spectrumLevel(92)], 40);
  assert.equal(spectrumLevel(800), 0);
  assert.equal(spectrumLevel(0.001), SPECTRUM_LEVELS.length - 1);
  assert.equal(tileStart(1, 79.9), 40);
});

test("自动亮度：轻声调亮，满格的不动", () => {
  const quiet = spectrumAutoGain(Array(100).fill(.04)), loud = spectrumAutoGain(Array(100).fill(1));
  assert.ok(quiet > 4 && quiet <= 6);
  assert.ok(loud < 1.2);
  assert.ok(Number.isFinite(spectrumAutoGain([0, 0])));
});

test("配色：0 是黑，满格是白，增益只会变亮", () => {
  const a = spectrumLut(1), b = spectrumLut(3);
  assert.equal(a[0], 0xff000000);
  assert.equal(a[255], 0xffffffff);
  assert.ok((b[100] >> 8 & 255) > (a[100] >> 8 & 255));
});

test("每列取到对应时间，跨图块和空缺都对", () => {
  const lut = Uint32Array.from({ length: 256 }, (_, i) => i + 1);
  const a = tile(0, 10, 10, x => x), b = tile(10, 5, 5, x => 100 + x);
  const out = new Uint32Array(16 * SPECTRUM_H);
  paintSpectrum(out, 16, { at: x => x + .5, step: 1, lut, tile: t => t < 10 ? a : t < 15 ? b : undefined });
  assert.deepEqual([...out.slice(0, 16)], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 101, 102, 103, 104, 105, 0]);
  assert.deepEqual([...out.slice(-16)], [...out.slice(0, 16)]);
});

test("缺这一档时拿别的档顶上，旧图块会清掉", async () => {
  const tiles = new SpectrumTiles();
  const coarse = tile(0, 160, 1);
  await put(tiles, 2, coarse);
  assert.equal(tiles.find(1, 50), coarse);
  const own = tile(40, 40, 1);
  await put(tiles, 1, own);
  assert.equal(tiles.find(1, 50), own);
  assert.equal(tiles.find(1, 500), undefined);

  for (let i = 0; i < 30; i++) {
    tiles.missing(0, [i * 10]);
    await put(tiles, 0, tile(i * 10, 10, 1));
  }
  assert.deepEqual(tiles.missing(0, [290]), []);
  assert.deepEqual(tiles.missing(0, [0]), [0]);
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Enhancer = require("../enhancer.js");

const PC = { tier: "pc", longEdge: 3840, totalPixels: 8294400 };
const PHONE = { tier: "phone", longEdge: 2560, totalPixels: 3686400 };
const TABLET = { tier: "tablet", longEdge: 3200, totalPixels: 5760000 };

test("clean keeps original size when within limits", () => {
  const target = Enhancer.computeEnhanceTarget(800, 600, "clean", PC);
  assert.equal(target.width, 800);
  assert.equal(target.height, 600);
  assert.equal(target.upscaled, false);
  assert.equal(target.scaled, false);
});

test("up2 doubles size when within limits", () => {
  const target = Enhancer.computeEnhanceTarget(800, 600, "up2", PC);
  assert.equal(target.width, 1600);
  assert.equal(target.height, 1200);
  assert.equal(target.upscaled, true);
});

test("up4 is capped at absolute 4K long edge and total pixels", () => {
  const target = Enhancer.computeEnhanceTarget(2000, 1500, "up4", PC);
  assert.ok(Math.max(target.width, target.height) <= 3840);
  assert.ok(target.width * target.height <= 8294400);
  // 縦横比 4:3 を維持する
  assert.ok(Math.abs(target.width / target.height - 2000 / 1500) < 0.01);
});

test("phone limits are stricter than PC limits", () => {
  const target = Enhancer.computeEnhanceTarget(2000, 1500, "up4", PHONE);
  assert.ok(Math.max(target.width, target.height) <= 2560);
  assert.ok(target.width * target.height <= 3686400);
});

test("tablet limits apply when device limits are the mid tier", () => {
  const target = Enhancer.computeEnhanceTarget(2000, 1500, "up4", TABLET);
  assert.ok(Math.max(target.width, target.height) <= 3200);
  assert.ok(target.width * target.height <= 5760000);
});

test("missing device limits fall back to absolute 4K cap", () => {
  const target = Enhancer.computeEnhanceTarget(2000, 1000, "up4", undefined);
  assert.ok(Math.max(target.width, target.height) <= Enhancer.ABSOLUTE_MAX_LONG_EDGE);
  assert.ok(target.width * target.height <= Enhancer.ABSOLUTE_MAX_PIXELS);
});

test("oversized device limits are clamped to absolute 4K cap", () => {
  const target = Enhancer.computeEnhanceTarget(3000, 3000, "up2", { longEdge: 99999, totalPixels: 999999999 });
  assert.ok(Math.max(target.width, target.height) <= 3840);
  assert.ok(target.width * target.height <= 8294400);
});

test("device tier limits match the documented table", () => {
  assert.deepEqual(Enhancer.TIERS.phone, { longEdge: 2560, totalPixels: 3686400 });
  assert.deepEqual(Enhancer.TIERS.tablet, { longEdge: 3200, totalPixels: 5760000 });
  assert.deepEqual(Enhancer.TIERS.pc, { longEdge: 3840, totalPixels: 8294400 });
  assert.equal(Enhancer.ABSOLUTE_MAX_LONG_EDGE, 3840);
  assert.equal(Enhancer.ABSOLUTE_MAX_PIXELS, 8294400);
});

test("off mode does not upscale", () => {
  const target = Enhancer.computeEnhanceTarget(640, 480, "off", PC);
  assert.equal(target.width, 640);
  assert.equal(target.height, 480);
  assert.equal(target.upscaled, false);
});

function makeCanvas(width, height, values) {
  const data = new Uint8ClampedArray(values);
  const canvas = {
    width,
    height,
    getContext() {
      return {
        getImageData: () => ({ data, width, height }),
        putImageData: () => {}
      };
    }
  };
  return { canvas, data };
}

function grayPixels(width, height, valueAt, alphaAt) {
  const values = [];
  for (let p = 0; p < width * height; p += 1) {
    const v = valueAt(p);
    values.push(v, v, v, alphaAt ? alphaAt(p) : 255);
  }
  return values;
}

test("enhancePixels keeps uniform image and alpha channel unchanged", () => {
  const alphas = [0, 128, 255, 64];
  const { canvas, data } = makeCanvas(2, 2, grayPixels(2, 2, () => 100, (p) => alphas[p]));
  const result = Enhancer.enhancePixels(canvas, { mode: "clean" });
  assert.equal(result, canvas);
  assert.equal(canvas.width, 2);
  assert.equal(canvas.height, 2);
  for (let p = 0; p < 4; p += 1) {
    assert.equal(data[p * 4], 100);
    assert.equal(data[p * 4 + 3], alphas[p]);
  }
});

test("enhancePixels reduces small noise in flat area but keeps alpha", () => {
  const center = 12;
  const { canvas, data } = makeCanvas(5, 5, grayPixels(5, 5, (p) => (p === center ? 106 : 100), () => 77));
  Enhancer.enhancePixels(canvas, { mode: "up2" });
  assert.ok(data[center * 4] < 106);
  assert.ok(data[center * 4] > 100);
  assert.equal(data[center * 4 + 3], 77);
});

test("enhancePixels increases contrast at a soft edge", () => {
  const values = [100, 100, 100, 160, 160, 160];
  const { canvas, data } = makeCanvas(6, 1, grayPixels(6, 1, (p) => values[p]));
  Enhancer.enhancePixels(canvas, { mode: "clean" });
  assert.ok(data[2 * 4] < 100);
  assert.ok(data[3 * 4] > 160);
});

test("enhancePixels handles 1x1 and single-row/column images", () => {
  const single = makeCanvas(1, 1, [10, 200, 30, 77]);
  Enhancer.enhancePixels(single.canvas, { mode: "up4" });
  assert.deepEqual(Array.from(single.data), [10, 200, 30, 77]);

  const column = makeCanvas(1, 4, grayPixels(1, 4, (p) => 50 + p * 10));
  Enhancer.enhancePixels(column.canvas, { mode: "clean" });
  assert.equal(column.data.length, 16);

  const row = makeCanvas(4, 1, grayPixels(4, 1, (p) => 50 + p * 10));
  Enhancer.enhancePixels(row.canvas, { mode: "clean" });
  assert.equal(row.data.length, 16);
});

test("enhancePixels ignores off/invalid modes and null canvas", () => {
  const canvas = {
    width: 1,
    height: 1,
    getContext() { throw new Error("must not be called"); }
  };
  assert.equal(Enhancer.enhancePixels(canvas, { mode: "off" }), canvas);
  assert.equal(Enhancer.enhancePixels(canvas, { mode: "up9" }), canvas);
  assert.equal(Enhancer.enhancePixels(canvas), canvas);
  assert.equal(Enhancer.enhancePixels(null, { mode: "clean" }), null);
});

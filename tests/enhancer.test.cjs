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

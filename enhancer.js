(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.ImageEnhancer = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // 出力の絶対上限（4K）: 長辺 3840px / 総画素数 8,294,400px (= 3840 x 2160)
  const ABSOLUTE_MAX_LONG_EDGE = 3840;
  const ABSOLUTE_MAX_PIXELS = 8294400;
  const MAX_CANVAS_DIMENSION = 8192;

  // 端末別の安全上限（長辺 px / 総画素数 px）
  // スマホ: メモリ4GB以下 または 短辺600px未満
  // タブレット・中位（メモリ不明含む）: 中間値
  // PC: 幅1024px以上 かつ メモリ8GB以上 -> 4K上限
  const TIERS = {
    phone: { longEdge: 2560, totalPixels: 3686400 },
    tablet: { longEdge: 3200, totalPixels: 5760000 },
    pc: { longEdge: 3840, totalPixels: 8294400 }
  };

  function clampNumber(value, min, max) {
    if (value < min) return min;
    if (value > max) return max;
    return value;
  }

  function safeNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  // 端末区分を判定する。Worker には window/screen がないため、メインスレッド（app.js）から
  // 計算済みの上限を渡すのが前提。この関数はメインスレッド用の補助・単体テスト用。
  function detectTier() {
    const memory = safeNumber(typeof navigator !== "undefined" ? navigator.deviceMemory : 0, 0);
    const innerWidth = safeNumber(typeof window !== "undefined" ? window.innerWidth : 0, 0);
    const screenWidth = safeNumber(typeof screen !== "undefined" ? screen.width : 0, 0);
    const screenHeight = safeNumber(typeof screen !== "undefined" ? screen.height : 0, 0);
    const shortEdge = Math.min(screenWidth, screenHeight);
    const width = innerWidth || screenWidth;
    if (width >= 1024 && memory >= 8) return "pc";
    if (memory > 0 && memory <= 4) return "phone";
    if (shortEdge > 0 && shortEdge < 600) return "phone";
    return "tablet";
  }

  function getDeviceLimits() {
    const tier = detectTier();
    const limits = TIERS[tier] || TIERS.tablet;
    return { tier, longEdge: limits.longEdge, totalPixels: limits.totalPixels };
  }

  // 元の縦横比を維持したまま、端末上限と4K絶対上限のどちらか厳しい方で目標サイズを決める。
  // mode: off/clean/up2/up4。off は呼び出し側でスキップする前提。
  function computeEnhanceTarget(sourceWidth, sourceHeight, mode, deviceLimits) {
    const sw = Math.max(1, Math.floor(safeNumber(sourceWidth, 1)));
    const sh = Math.max(1, Math.floor(safeNumber(sourceHeight, 1)));
    let scale = 1;
    if (mode === "up2") scale = 2;
    else if (mode === "up4") scale = 4;

    const deviceLong = deviceLimits && Number.isFinite(deviceLimits.longEdge) ? deviceLimits.longEdge : ABSOLUTE_MAX_LONG_EDGE;
    const devicePixels = deviceLimits && Number.isFinite(deviceLimits.totalPixels) ? deviceLimits.totalPixels : ABSOLUTE_MAX_PIXELS;
    const maxLong = Math.min(deviceLong, ABSOLUTE_MAX_LONG_EDGE);
    const maxPixels = Math.min(devicePixels, ABSOLUTE_MAX_PIXELS);

    let width = Math.max(1, Math.round(sw * scale));
    let height = Math.max(1, Math.round(sh * scale));

    // 長辺の上限で調整（縦横比維持）。切り上げで上限を超えないよう切り捨てる。
    const longEdgeNow = Math.max(width, height);
    if (longEdgeNow > maxLong) {
      const s = maxLong / longEdgeNow;
      width = Math.max(1, Math.floor(width * s));
      height = Math.max(1, Math.floor(height * s));
    }

    // 総画素数の上限で調整（縦横比維持）
    let pixels = width * height;
    if (pixels > maxPixels) {
      const s = Math.sqrt(maxPixels / pixels);
      width = Math.max(1, Math.floor(width * s));
      height = Math.max(1, Math.floor(height * s));
    }

    width = Math.min(width, MAX_CANVAS_DIMENSION);
    height = Math.min(height, MAX_CANVAS_DIMENSION);
    return {
      width,
      height,
      scale: scale > 1 ? scale : 1,
      upscaled: width > sw || height > sh,
      // 既存UIの「縮小しました」表示と合わせ、scaled は縮小したときだけ true。
      scaled: width < sw || height < sh,
      capped: (scale > 1 && (width < sw * scale || height < sh * scale)) || (scale === 1 && (width < sw || height < sh))
    };
  }

  // 分離可能なボックスぼかし（3x3相当）。Edge ではなく効率のため水平・垂直の 2 パス。
  function boxBlur(plane, w, h) {
    if (w <= 0 || h <= 0) return plane;
    const temp = new Float32Array(w * h);
    const radius = 1;
    for (let y = 0; y < h; y += 1) {
      const row = y * w;
      for (let x = 0; x < w; x += 1) {
        let sum = 0;
        let count = 0;
        for (let k = -radius; k <= radius; k += 1) {
          const xx = x + k;
          if (xx >= 0 && xx < w) {
            sum += plane[row + xx];
            count += 1;
          }
        }
        temp[row + x] = sum / count;
      }
    }
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let sum = 0;
        let count = 0;
        for (let k = -radius; k <= radius; k += 1) {
          const yy = y + k;
          if (yy >= 0 && yy < h) {
            sum += temp[yy * w + x];
            count += 1;
          }
        }
        plane[y * w + x] = sum / count;
      }
    }
    return plane;
  }

  // 非AI処理: 軽微なエッジ保存ノイズ低減 + 適応アンシャープマスク。
  // AIで失われた細部を再生成するものではなく、補間で拡大した画素の輪郭を整える。
  function enhancePixels(canvas, options) {
    const mode = options && options.mode;
    if ((mode !== "clean" && mode !== "up2" && mode !== "up4") || !canvas) return canvas;
    try {
      const ctx = canvas.getContext("2d");
      if (!ctx) return canvas;
      const width = canvas.width;
      const height = canvas.height;
      if (!width || !height) return canvas;
      const imageData = ctx.getImageData(0, 0, width, height);
      const data = imageData.data;
      const pixels = width * height;
      if (!pixels) return canvas;

      const blurR = new Float32Array(pixels);
      const blurG = new Float32Array(pixels);
      const blurB = new Float32Array(pixels);
      for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
        blurR[p] = data[i];
        blurG[p] = data[i + 1];
        blurB[p] = data[i + 2];
      }
      boxBlur(blurR, width, height);
      boxBlur(blurG, width, height);
      boxBlur(blurB, width, height);

      // 平坦な領域だけぼかし方向へ寄せて軽いノイズを低減（エッジは残す）。
      const NR_STRENGTH = 0.5;
      const NR_FLAT = 10;
      // 適応アンシャープマスク: ぼかしとの差（輪郭）を適度に強調。
      const US_AMOUNT = 0.6;
      const US_THRESHOLD = 6;

      for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
        let r = data[i];
        let g = data[i + 1];
        let b = data[i + 2];
        const br = blurR[p];
        const bg = blurG[p];
        const bb = blurB[p];

        const flat = Math.abs(r - br) < NR_FLAT && Math.abs(g - bg) < NR_FLAT && Math.abs(b - bb) < NR_FLAT;
        if (flat) {
          r += NR_STRENGTH * (br - r);
          g += NR_STRENGTH * (bg - g);
          b += NR_STRENGTH * (bb - b);
        }

        const ur = r - br;
        const ug = g - bg;
        const ub = b - bb;
        if (Math.abs(ur) > US_THRESHOLD) r += US_AMOUNT * ur;
        if (Math.abs(ug) > US_THRESHOLD) g += US_AMOUNT * ug;
        if (Math.abs(ub) > US_THRESHOLD) b += US_AMOUNT * ub;

        data[i] = clampNumber(r, 0, 255);
        data[i + 1] = clampNumber(g, 0, 255);
        data[i + 2] = clampNumber(b, 0, 255);
      }
      ctx.putImageData(imageData, 0, 0);
      return canvas;
    } catch (error) {
      // 非対応環境や処理失敗時は補正なしの標準出力へ戻す（挙動の破綻を防ぐ）。
      return canvas;
    }
  }

  return Object.freeze({
    ABSOLUTE_MAX_LONG_EDGE,
    ABSOLUTE_MAX_PIXELS,
    TIERS,
    detectTier,
    getDeviceLimits,
    computeEnhanceTarget,
    enhancePixels
  });
});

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

  // 1チャンネル分の水平ぼかし（3画素平均）を out へ書く。範囲外は数えない（従来どおり）。
  function fillBlurredRow(data, width, y, channel, out) {
    const base = y * width * 4 + channel;
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let count = 0;
      for (let k = -1; k <= 1; k += 1) {
        const xx = x + k;
        if (xx >= 0 && xx < width) {
          sum += data[base + xx * 4];
          count += 1;
        }
      }
      out[x] = sum / count;
    }
  }

  // 3x3ボックスぼかしを1チャンネルずつ行単位で流し、ぼかした行を visitRow へ渡す。
  // 全チャンネル分のFloat32平面は持たず、行バッファ（幅×4byte）を使い回す。
  // 行バッファは対象チャンネルの元画素から先に計算するため、処理済みの行を
  // 書き換えても後続行のぼかし結果には影響しない。
  function streamBlurredRows(data, width, height, channel, rows, blurredRow, visitRow) {
    let rowPrev = rows[0];
    let rowCurr = rows[1];
    let rowNext = rows[2];
    fillBlurredRow(data, width, 0, channel, rowCurr);
    if (height > 1) fillBlurredRow(data, width, 1, channel, rowNext);
    for (let y = 0; y < height; y += 1) {
      const hasPrev = y > 0;
      const hasNext = y < height - 1;
      const count = 1 + (hasPrev ? 1 : 0) + (hasNext ? 1 : 0);
      for (let x = 0; x < width; x += 1) {
        let sum = rowCurr[x];
        if (hasPrev) sum += rowPrev[x];
        if (hasNext) sum += rowNext[x];
        blurredRow[x] = sum / count;
      }
      visitRow(y, blurredRow);
      // 行バッファをずらし、次に必要な行だけを計算する。
      const spare = rowPrev;
      rowPrev = rowCurr;
      rowCurr = rowNext;
      rowNext = spare;
      if (y + 2 < height) fillBlurredRow(data, width, y + 2, channel, rowNext);
    }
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

      // 平坦な領域だけぼかし方向へ寄せて軽いノイズを低減（エッジは残す）。
      const NR_STRENGTH = 0.5;
      const NR_FLAT = 10;
      // 適応アンシャープマスク: ぼかしとの差（輪郭）を適度に強調。
      const US_AMOUNT = 0.6;
      const US_THRESHOLD = 6;

      // ピークメモリ削減: ぼかし平面を全チャンネル分保持せず、行バッファを使い回す。
      // 保持するのは平坦判定の Uint8Array 1枚（1画素1byte）だけ。
      // 変更前: Float32Array 4枚（ぼかし3枚＋作業用1枚）＋ImageDataで4K時 約166MB。
      // 変更後: 平坦判定1枚＋行バッファ＋ImageDataで4K時 約42MB。
      // ぼかしは平坦判定と適用で2回計算するが、計算結果は変更前と同一に保つ。
      const flat = new Uint8Array(pixels).fill(1);
      const rows = [new Float32Array(width), new Float32Array(width), new Float32Array(width), new Float32Array(width)];
      const blurredRow = rows[3];

      for (let channel = 0; channel < 3; channel += 1) {
        streamBlurredRows(data, width, height, channel, rows, blurredRow, (y, blurred) => {
          const rowBase = y * width;
          for (let x = 0; x < width; x += 1) {
            const p = rowBase + x;
            if (flat[p] && Math.abs(data[p * 4 + channel] - blurred[x]) >= NR_FLAT) flat[p] = 0;
          }
        });
      }

      for (let channel = 0; channel < 3; channel += 1) {
        streamBlurredRows(data, width, height, channel, rows, blurredRow, (y, blurred) => {
          const rowBase = y * width;
          for (let x = 0; x < width; x += 1) {
            const p = rowBase + x;
            const i = p * 4 + channel;
            let value = data[i];
            const blurValue = blurred[x];
            if (flat[p]) value += NR_STRENGTH * (blurValue - value);
            const diff = value - blurValue;
            if (Math.abs(diff) > US_THRESHOLD) value += US_AMOUNT * diff;
            data[i] = clampNumber(value, 0, 255);
          }
        });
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

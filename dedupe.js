/* 问渠学堂 PPT 下载器 — 保守内容去重
 *
 * 只在能"证明"两张图内容完全相同时才去重，数据完整性优先于去重效率。
 * 该模块为导出可选项：仅当用户在面板/弹窗勾选"保守去重"时，content.js 才会创建去重器；
 * 未勾选时不做任何哈希或解码（保持上游原始下载行为）。
 *
 *  A. 字节级相同：SHA-256（Web Crypto crypto.subtle，安全上下文下可用）完全一致
 *     （与 URL、文件名无关；同一文件即同一动画，动图同样适用）。
 *  B. 像素级相同：不同编码/元数据，但解码后尺寸与完整像素完全一致，且所有像素均完全不透明，
 *     且不超过内置像素上限（超大图跳过像素比对，避免内存压力）。统一按 EXIF 方向解码。
 *  动图检测以文件签名为准：PNG 完整解析块序列找 acTL；WebP 校验 RIFF 结构与 VP8X 动画位；
 *  AVIF/HEIF 等 ISO-BMFF 容器一律保守按可能动图处理（当前解析器只读 ftyp 品牌，
 *  品牌本身不足以证明静态安全）；未知、损坏或 MIME 与签名冲突时同样保守。
 *  含非完全不透明像素的图片跳过像素比对（画布预乘往返的无损性未经浏览器实测验证）。
 *  任何一步失败（哈希、解码、取像素）都保留原图。
 *  感知哈希、相似度、时间戳、序号等一律不作为删除依据；无法证明相同就保留。
 *
 * 该文件同时运行于浏览器（content script，暴露全局 WQXTDedupe）与 Node 测试（module.exports）。
 */
(() => {
  'use strict';

  /* ---------- SHA-256（Web Crypto 原生实现） ---------- */

  // parts: Uint8Array（或 Uint8ClampedArray）数组，逻辑上首尾相接后求哈希；返回 64 位小写 hex
  // 依赖安全上下文中的 crypto.subtle（页面为 HTTPS；Chrome 37+ 支持，扩展声明的最低版本 102 必然满足）。
  // 不可用或失败时抛错 → 上层按"哈希失败"保留图片，绝不削弱相等性判据。
  async function sha256OfParts(parts) {
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (!subtle) throw new Error('crypto.subtle 不可用（需要安全上下文）');
    let total = 0;
    for (const part of parts) total += part.length;
    // native digest 只接受单一 BufferSource，多段需拼接一次（瞬时的额外一份像素拷贝）
    const data = new Uint8Array(total);
    let off = 0;
    for (const part of parts) {
      data.set(part, off);
      off += part.length;
    }
    const digest = await subtle.digest('SHA-256', data);
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
    return hex;
  }

  /* ---------- 文件签名与容器结构解析（动图检测以签名为准，不信任 MIME） ---------- */

  function asciiAt(bytes, start, end) {
    let s = '';
    const stop = Math.min(end, bytes.length);
    for (let i = start; i < stop; i += 1) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function magicIs(bytes, text) {
    if (bytes.length < text.length) return false;
    for (let i = 0; i < text.length; i += 1) {
      if (bytes[i] !== text.charCodeAt(i)) return false;
    }
    return true;
  }

  function u32be(bytes, off) {
    return ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
  }

  function u32le(bytes, off) {
    return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
  }

  // 通过字节签名识别容器格式；无法识别返回 null（未知/损坏 → 保守处理）
  function detectSignature(b) {
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (b.length >= 8 && pngSig.every((v, i) => b[i] === v)) return 'png';
    if (magicIs(b, 'GIF87a') || magicIs(b, 'GIF89a')) return 'gif';
    if (magicIs(b, 'RIFF') && b.length >= 12 && asciiAt(b, 8, 12) === 'WEBP') return 'webp';
    if (b.length >= 12 && asciiAt(b, 4, 8) === 'ftyp') return 'bmff';
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    if (magicIs(b, 'BM')) return 'bmp';
    const head = asciiAt(b, 0, 256);
    if (head.includes('<svg') || head.startsWith('<?xml')) return 'svg';
    return null;
  }

  // 各签名家族对应的 MIME 关键字（用于冲突判定）
  const SIG_FAMILY = {
    png: ['png', 'apng'],
    gif: ['gif'],
    webp: ['webp'],
    bmff: ['avif', 'avis', 'heic', 'heif'],
    jpeg: ['jpeg', 'jpg'],
    bmp: ['bmp'],
    svg: ['svg']
  };

  // MIME 明确声称了其他图片格式 → 视为签名冲突
  function mimeConflicts(sig, type) {
    const family = SIG_FAMILY[sig] || [];
    const known = ['apng', 'avif', 'avis', 'bmp', 'gif', 'heic', 'heif', 'jpeg', 'jpg', 'png', 'svg', 'webp'];
    return known.some((t) => type.includes(t) && !family.includes(t));
  }

  /* 解析 PNG 块序列寻找 acTL（APNG 动画标志）。
   * 返回 true=动图 / false=确认静态 / null=结构损坏或不确定。
   * 按实际块结构（长度 + 类型 + 数据 + CRC）走完整序列，不依赖固定字节窗口。 */
  function pngHasAcTL(b) {
    let off = 8; // 跳过 8 字节签名（调用前已验证）
    while (off + 12 <= b.length) {
      const length = u32be(b, off);
      const type = asciiAt(b, off + 4, off + 8);
      if (type === 'acTL') return true;
      if (type === 'IEND') return false; // 块序列结束
      // 边界校验：length + 类型 + CRC 必须完整落在数据内
      const next = off + 12 + length;
      if (next > b.length) return null;
      off = next;
    }
    return null; // 序列不完整 → 不确定
  }

  /* 解析 RIFF/WebP 结构：VP8X 动画位 / VP8·VP8L 静态 / ANIM·ANMF 动画。
   * 返回 true=动图 / false=确认静态 / null=结构损坏或不确定。 */
  function webpIsAnimated(b) {
    if (b.length < 20) return null;
    const riffSize = u32le(b, 4);
    if (riffSize < 4 || riffSize + 8 > b.length) return null; // 声明尺寸超过实际数据 → 损坏
    const end = riffSize + 8;
    let off = 12;
    while (off + 8 <= end) {
      const fourcc = asciiAt(b, off, off + 4);
      const size = u32le(b, off + 4);
      if (fourcc === 'VP8X') {
        if (off + 9 > end) return null;
        return Boolean(b[off + 8] & 0x02); // 标志字节 bit1 = ANIM
      }
      if (fourcc === 'VP8 ' || fourcc === 'VP8L') return false;
      if (fourcc === 'ANIM' || fourcc === 'ANMF') return true;
      if (off + 8 + size > end) return null; // 块越界 → 损坏
      off += 8 + size + (size & 1); // RIFF 块按 2 字节对齐
    }
    return null; // 未出现可判定的块 → 不确定
  }

  /* AVIF/HEIF 等 ISO-BMFF 容器：当前解析器只读 ftyp 品牌，品牌本身不足以证明静态安全
   * （容器内仍可能包含动画序列），一律保守按可能动图处理 → 跳过像素比对。 */
  function bmffLikelyAnimated() {
    return true;
  }

  /* 动图判定：优先文件签名与容器结构；MIME 仅用于冲突检查。
   * 任何不确定（损坏、未知格式、签名与 MIME 冲突）都按可能动图处理 → 跳过像素比对。 */
  function looksAnimated(bytes, mime) {
    try {
      const type = String(mime || '').toLowerCase();
      const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(0);
      const sig = detectSignature(b);

      if (sig === 'png') {
        if (pngHasAcTL(b) !== false) return true;
        return mimeConflicts(sig, type);
      }
      if (sig === 'webp') {
        if (webpIsAnimated(b) !== false) return true;
        return mimeConflicts(sig, type);
      }
      if (sig === 'bmff') {
        if (bmffLikelyAnimated(b)) return true;
        return mimeConflicts(sig, type);
      }
      if (sig === 'gif' || sig === 'svg') return true;
      if (sig === 'jpeg' || sig === 'bmp') return mimeConflicts(sig, type);
      return true; // 未知 / 损坏 → 一律保守
    } catch {
      return true; // 检测失败 → 保守处理
    }
  }

  /* ---------- 默认像素解码（仅浏览器）：统一 EXIF 方向，保留 alpha ---------- */

  // 像素级比对的尺寸上限（16MP）：超过则跳过像素提取与比对，避免画布/内存压力（字节级不受影响）
  const MAX_PIXELS_FOR_COMPARE = 16 * 1024 * 1024;

  async function defaultDecodePixels(bytes, mime) {
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
      throw new Error('当前环境不支持图片解码');
    }
    const blob = new Blob([bytes], { type: mime || 'application/octet-stream' });
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    try {
      // 尺寸守卫前置：解码后立即检查，超大图不创建 OffscreenCanvas、不调用 getImageData
      if ((bitmap.width >>> 0) * (bitmap.height >>> 0) > MAX_PIXELS_FOR_COMPARE) {
        throw new Error(`图片超出像素比对上限（${bitmap.width}×${bitmap.height}）`);
      }
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('无法创建画布上下文');
      ctx.drawImage(bitmap, 0, 0);
      const data = ctx.getImageData(0, 0, bitmap.width, bitmap.height); // 未预乘 RGBA，alpha 保留
      return { width: bitmap.width, height: bitmap.height, rgba: data.data };
    } finally {
      // 无论成功、守卫拦截还是画布失败，都必须释放位图
      if (bitmap && typeof bitmap.close === 'function') bitmap.close();
    }
  }

  /* ---------- 去重器 ---------- */

  function pixelKeyParts(pixels) {
    // 像素指纹 = 宽 + 高 + 全部 RGBA 字节
    const header = new Uint8Array(8);
    const dv = new DataView(header.buffer);
    dv.setUint32(0, pixels.width >>> 0);
    dv.setUint32(4, pixels.height >>> 0);
    return [header, pixels.rgba];
  }

  // 画布预乘往返无法保证半透明像素无损还原（未经浏览器实测验证），
  // 含非完全不透明像素时保守跳过像素级比对，避免不同原图经量化后碰撞误删。
  function hasNonOpaqueAlpha(rgba) {
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i] !== 255) return true;
    }
    return false;
  }

  // options.hashBytes / options.decodePixels 仅供测试注入；浏览器使用默认实现
  function createSlideDeduper(options = {}) {
    const hashBytes = options.hashBytes || sha256OfParts;
    const decodePixels = options.decodePixels || defaultDecodePixels;
    const seen = new Map(); // key -> 首次“保留”图目的记录（b: 字节级 / p: 像素级，命名空间隔离）
    let considered = 0;

    return {
      // entry: { bytes, mime }；返回 { keep, reason, index, first? }
      async consider(entry) {
        const bytes = entry?.bytes;
        considered += 1;
        const current = { index: considered };

        if (!(bytes instanceof Uint8Array) || !bytes.length) {
          return { keep: true, reason: 'no-bytes', index: current.index };
        }

        let byteKey = null;
        try {
          byteKey = `b:${await hashBytes([bytes])}`;
        } catch {
          return { keep: true, reason: 'hash-failed', index: current.index }; // 哈希失败 → 保留
        }
        const byteHit = seen.get(byteKey);
        if (byteHit) {
          return { keep: false, reason: 'byte-identical', index: current.index, first: byteHit.index };
        }

        // 像素级比对仅用于静态且完全不透明的图；任何解码失败都保留原图
        let pixelKey = null;
        if (!looksAnimated(bytes, entry.mime)) {
          try {
            const pixels = await decodePixels(bytes, entry.mime);
            if (!pixels || !(pixels.width > 0) || !(pixels.height > 0) || !pixels.rgba?.length) {
              throw new Error('像素数据为空');
            }
            if (!hasNonOpaqueAlpha(pixels.rgba) &&
                (pixels.width >>> 0) * (pixels.height >>> 0) <= MAX_PIXELS_FOR_COMPARE) {
              pixelKey = `p:${await hashBytes(pixelKeyParts(pixels))}`;
            }
          } catch {
            pixelKey = null; // 解码/取像素/哈希失败 → 不做像素比对，保留本图
          }
        }

        if (pixelKey) {
          const pixelHit = seen.get(pixelKey);
          if (pixelHit) {
            // 像素级排除时同样登记字节哈希，并指向首次保留的那张：
            // 之后即使解码暂时失败，相同字节仍能按字节级排除，且引用不指向被排除的中间图
            seen.set(byteKey, pixelHit);
            return { keep: false, reason: 'pixel-identical', index: current.index, first: pixelHit.index };
          }
        }

        seen.set(byteKey, current);
        if (pixelKey) seen.set(pixelKey, current);
        return { keep: true, reason: pixelKey ? 'unique' : 'unique-byte-only', index: current.index };
      }
    };
  }

  const api = {
    createSlideDeduper,
    looksAnimated,
    sha256OfParts,
    defaultDecodePixels,
    pngHasAcTL,
    webpIsAnimated,
    bmffLikelyAnimated,
    detectSignature
  };

  globalThis.WQXTDedupe = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();

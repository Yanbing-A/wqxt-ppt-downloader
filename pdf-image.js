/* 问渠学堂 PPT 下载器 — 图片 → PDF 就绪形态（纯模块，无 chrome 依赖）
 *
 * prepare({ bytes, mime }, deps?)：
 *   依据文件签名识别格式（复用 WQXTDedupe.detectSignature），不信任 MIME。
 *   jpeg/png → 原始字节直嵌（例外：EXIF 方向≠1、渐进式/CMYK JPEG、交错 PNG → 转换，见 note）
 *   webp/gif/bmp/avif 等 → createImageBitmap 解码（EXIF from-image）→ Canvas → PNG 字节
 *   GIF/动图取首帧；SVG 经 <img> + data URL 光栅化（自包含，不发起网络请求）
 *   转换失败抛错（含来源格式），由上游计为该页失败，绝不产生空白页
 *
 * prepare 结果含 convertToPng()：仅直嵌形态提供，作为直嵌失败的运行时兜底。
 * deps.decodeBitmap / deps.encodePng 仅供测试注入；浏览器使用默认实现。
 *
 * 同时供浏览器（全局 WQXTImageToPdf）与 Node 测试（module.exports）使用。
 */
(() => {
  'use strict';

  /* ---------- 字节扫描：尺寸 / 直嵌安全性 ---------- */

  function asciiAt(bytes, start, end) {
    let s = '';
    const stop = Math.min(end, bytes.length);
    for (let i = start; i < stop; i += 1) s += String.fromCharCode(bytes[i]);
    return s;
  }

  // 解析 TIFF IFD0 的 Orientation 标签（0x0112）；无 EXIF/损坏 → 0
  function parseExifOrientation(bytes, tiffStart, end) {
    if (tiffStart + 8 > end) return 0;
    const le = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
    const be = bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d;
    if (!le && !be) return 0;
    const u16 = (o) => (le ? bytes[o] | (bytes[o + 1] << 8) : (bytes[o] << 8) | bytes[o + 1]);
    const u32 = (o) => (le
      ? (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0
      : ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0);
    const ifd = tiffStart + u32(tiffStart + 4);
    if (ifd + 2 > end) return 0;
    const count = u16(ifd);
    for (let i = 0; i < count; i += 1) {
      const entry = ifd + 2 + i * 12;
      if (entry + 12 > end) break;
      if (u16(entry) === 0x0112) return u16(entry + 8);
    }
    return 0;
  }

  // 扫描 JPEG 头部：尺寸、EXIF 方向、渐进式、CMYK（SOS 前的分段，不读扫描数据）
  function scanJpeg(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      throw new Error('不是有效 JPEG（缺少 SOI）');
    }
    const result = { width: 0, height: 0, orientation: 1, progressive: false, cmyk: false };
    let off = 2;
    while (off + 4 <= bytes.length) {
      if (bytes[off] !== 0xff) {
        off += 1;
        continue;
      }
      const marker = bytes[off + 1];
      if (marker === 0xff) {
        off += 1; // 填充字节
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS（头部信息已齐）
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
        off += 2;
        continue;
      }
      const len = (bytes[off + 2] << 8) | bytes[off + 3];
      if (len < 2 || off + 2 + len > bytes.length) break; // 结构损坏 → 按已解析信息返回
      if (marker === 0xe1 && asciiAt(bytes, off + 4, off + 10) === 'Exif\0\0') {
        result.orientation = parseExifOrientation(bytes, off + 10, off + 2 + len) || 1;
      }
      // SOFn（SOF0/1/2/…，排除 DHT/DAC/JPG）
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        result.progressive = marker === 0xc2;
        result.height = (bytes[off + 5] << 8) | bytes[off + 6];
        result.width = (bytes[off + 7] << 8) | bytes[off + 8];
        result.cmyk = bytes[off + 9] === 4; // 4 分量 = CMYK
      }
      off += 2 + len;
    }
    if (!result.width || !result.height) throw new Error('无法从 JPEG 头部解析尺寸');
    return result;
  }

  // 扫描 PNG IHDR（固定为首块）：尺寸、颜色类型、是否交错
  function scanPng(bytes) {
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < 33 || !sig.every((v, i) => bytes[i] === v)) throw new Error('不是有效 PNG');
    const width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
    const height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    if (!width || !height) throw new Error('无法从 PNG 头部解析尺寸');
    return { width, height, colorType: bytes[25], interlaced: bytes[28] !== 0 };
  }

  /* ---------- 默认解码（浏览器） ---------- */

  function bytesToBase64(bytes) {
    const chunk = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  // 无固有尺寸（width/height 缺失）的 SVG：按 viewBox 比例取长边 1920 光栅化
  function svgFallbackSize(text) {
    const vb = /viewBox\s*=\s*["']\s*(-?[\d.]+)[\s,]+(-?[\d.]+)[\s,]+(-?[\d.]+)[\s,]+(-?[\d.]+)/.exec(text);
    if (vb) {
      const w = parseFloat(vb[3]);
      const h = parseFloat(vb[4]);
      if (w > 0 && h > 0) {
        return w >= h
          ? { width: 1920, height: Math.max(1, Math.round((1920 * h) / w)) }
          : { width: Math.max(1, Math.round((1920 * w) / h)), height: 1920 };
      }
    }
    return { width: 1920, height: 1080 };
  }

  // 解码为可绘制对象 { width, height, drawImage(ctx), close? }
  async function defaultDecode(bytes, mimeHint, sourceFormat) {
    if (sourceFormat === 'svg') {
      let text = '';
      try {
        text = new TextDecoder().decode(bytes);
      } catch {
        // 解码失败时按默认尺寸兜底
      }
      return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => {
          try {
            const size = (image.naturalWidth > 0 && image.naturalHeight > 0)
              ? { width: image.naturalWidth, height: image.naturalHeight }
              : svgFallbackSize(text);
            resolve({
              width: size.width,
              height: size.height,
              drawImage: (ctx) => ctx.drawImage(image, 0, 0, size.width, size.height),
              close: () => {
                image.onload = null;
                image.onerror = null;
                image.src = '';
              }
            });
          } catch (error) {
            reject(error);
          }
        };
        image.onerror = () => reject(new Error('SVG 浏览器解码失败'));
        image.src = `data:image/svg+xml;base64,${bytesToBase64(bytes)}`;
      });
    }
    if (typeof createImageBitmap !== 'function') throw new Error('当前环境不支持图片解码');
    const blob = new Blob([bytes], { type: mimeHint || 'application/octet-stream' });
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    return {
      width: bitmap.width,
      height: bitmap.height,
      drawImage: (ctx) => ctx.drawImage(bitmap, 0, 0),
      close: () => bitmap.close()
    };
  }

  // 位图 → PNG 字节（OffscreenCanvas 优先，DOM canvas 兜底）
  async function defaultEncodePng(drawable) {
    let blob;
    if (typeof OffscreenCanvas === 'function') {
      const canvas = new OffscreenCanvas(drawable.width, drawable.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法创建画布上下文');
      drawable.drawImage(ctx);
      blob = await canvas.convertToBlob({ type: 'image/png' });
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = drawable.width;
      canvas.height = drawable.height;
      drawable.drawImage(canvas.getContext('2d'));
      blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    }
    if (!blob) throw new Error('画布 PNG 编码失败');
    return new Uint8Array(await blob.arrayBuffer());
  }

  async function convertToPngBytes(bytes, mimeHint, sourceFormat, deps) {
    const decode = (deps && deps.decodeBitmap) || defaultDecode;
    const encode = (deps && deps.encodePng) || defaultEncodePng;
    const drawable = await decode(bytes, mimeHint, sourceFormat);
    try {
      if (!drawable || !(drawable.width > 0) || !(drawable.height > 0) || typeof drawable.drawImage !== 'function') {
        throw new Error('解码结果无效');
      }
      return await encode(drawable);
    } finally {
      if (drawable.close) {
        try {
          drawable.close();
        } catch {
          // 释放失败不影响转换结果
        }
      }
    }
  }

  /* ---------- prepare ---------- */

  async function prepare({ bytes, mime } = {}, deps = null) {
    if (!(bytes instanceof Uint8Array)) throw new Error('图片字节必须是 Uint8Array');
    if (!bytes.length) throw new Error('图片字节为空');
    const type = String(mime || '').toLowerCase();
    const dedupeApi = globalThis.WQXTDedupe || null;
    const detect = (deps && deps.detectSignature)
      || (dedupeApi && dedupeApi.detectSignature)
      || (() => null);
    const sourceFormat = detect(bytes); // 'jpeg'|'png'|'gif'|'webp'|'bmp'|'bmff'|'svg'|null

    // 动图标记仅用于日志提示（转换/嵌入天然取首帧，不做行为门控）
    const animated = dedupeApi ? dedupeApi.looksAnimated(bytes, type) : false;
    // 统一兜底合同：返回 { format: 'png', bytes }
    const toPngResult = async () => ({
      format: 'png',
      bytes: await convertToPngBytes(bytes, type, sourceFormat, deps)
    });

    if (sourceFormat === 'jpeg') {
      const info = scanJpeg(bytes);
      // EXIF 方向≠1、渐进式、CMYK：直嵌会显示错误方向/被 pdf-lib 拒绝/色彩异常 → 转换烘焙
      if (info.orientation === 1 && !info.progressive && !info.cmyk) {
        return {
          format: 'jpeg', bytes, direct: true, sourceFormat: 'jpeg',
          animated: false, note: '', convertToPng: toPngResult
        };
      }
      const note = info.orientation !== 1 ? 'exif-orientation' : (info.progressive ? 'progressive-jpeg' : 'cmyk-jpeg');
      try {
        const converted = await toPngResult();
        return { format: converted.format, bytes: converted.bytes, direct: false, sourceFormat: 'jpeg', animated: false, note };
      } catch (error) {
        throw new Error(`图片转换失败（jpeg）: ${String(error?.message || error)}`);
      }
    }

    if (sourceFormat === 'png') {
      const info = scanPng(bytes);
      if (!info.interlaced) {
        return {
          format: 'png', bytes, direct: true, sourceFormat: 'png',
          animated, note: '', convertToPng: toPngResult
        };
      }
      try {
        const converted = await toPngResult();
        return { format: converted.format, bytes: converted.bytes, direct: false, sourceFormat: 'png', animated, note: 'interlaced-png' };
      } catch (error) {
        throw new Error(`图片转换失败（png）: ${String(error?.message || error)}`);
      }
    }

    // webp / gif / bmp / bmff(AVIF 等) / svg / 未知 → 转换（动图/不支持即首帧或失败）
    try {
      const converted = await toPngResult();
      return {
        format: converted.format, bytes: converted.bytes, direct: false,
        sourceFormat: sourceFormat || 'unknown', animated, note: ''
      };
    } catch (error) {
      throw new Error(`图片转换失败（${sourceFormat || 'unknown'}）: ${String(error?.message || error)}`);
    }
  }

  const api = { prepare, scanJpeg, scanPng, svgFallbackSize, parseExifOrientation };
  globalThis.WQXTImageToPdf = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();

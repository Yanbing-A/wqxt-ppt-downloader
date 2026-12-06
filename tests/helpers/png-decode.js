/* 测试辅助：纯 JS PNG 解码器（返回 RGBA），替代浏览器 createImageBitmap，
 * 供 Node 环境下测试 dedupe.js 的像素比对路径。支持 8-bit colorType 2(RGB)/6(RGBA)、
 * 全部 5 种行过滤器；APNG 只解第一帧（去重器对动图本就不做像素比对）。 */
'use strict';

const zlib = require('node:zlib');

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngFirstFrame(buffer) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(signature)) throw new Error('不是 PNG 文件');

  let width = 0;
  let height = 0;
  let colorType = 0;
  const idatParts = [];
  let offset = 8;

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8) throw new Error('仅支持 8-bit 位深');
      colorType = data[9];
      if (colorType !== 2 && colorType !== 6) throw new Error(`不支持的颜色类型 ${colorType}`);
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }

  if (!width || !height || !idatParts.length) throw new Error('PNG 缺少关键数据块');

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  if (raw.length < (stride + 1) * height) throw new Error('像素数据不完整');

  // 还原（unfilter）
  const recon = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const rowStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const rawX = raw[y * (stride + 1) + 1 + x];
      const left = x >= bpp ? recon[rowStart + x - bpp] : 0;
      const up = y > 0 ? recon[rowStart - stride + x] : 0;
      const upLeft = (y > 0 && x >= bpp) ? recon[rowStart - stride + x - bpp] : 0;
      let value;
      switch (filter) {
        case 0: value = rawX; break;
        case 1: value = rawX + left; break;
        case 2: value = rawX + up; break;
        case 3: value = rawX + Math.floor((left + up) / 2); break;
        case 4: value = rawX + paeth(left, up, upLeft); break;
        default: throw new Error(`未知行过滤器 ${filter}`);
      }
      recon[rowStart + x] = value & 0xff;
    }
  }

  // 统一输出 RGBA（RGB 补 alpha=255）
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += bpp, j += 4) {
    rgba[j] = recon[i];
    rgba[j + 1] = recon[i + 1];
    rgba[j + 2] = recon[i + 2];
    rgba[j + 3] = bpp === 4 ? recon[i + 3] : 255;
  }
  return { width, height, rgba };
}

module.exports = { decodePngFirstFrame };

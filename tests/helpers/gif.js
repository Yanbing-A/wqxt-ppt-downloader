/* 测试辅助：纯 JS 构造最小静态 GIF（GIF89a，标准 LZW 编码，零第三方依赖） */
'use strict';

// GIF LZW 编码（LSB 位序；码宽增长与解码端同步：新增码号 == 2^codeSize 时 codeSize+1）
function lzwEncode(indices, minCodeSize) {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let nextCode = eoiCode + 1;
  let codeSize = minCodeSize + 1;
  const dict = new Map();
  const out = [];
  let acc = 0;
  let bits = 0;

  const emit = (code) => {
    acc |= code << bits;
    bits += codeSize;
    while (bits >= 8) {
      out.push(acc & 0xff);
      acc >>= 8;
      bits -= 8;
    }
  };

  emit(clearCode);
  let current = indices[0];
  for (let i = 1; i < indices.length; i += 1) {
    const k = indices[i];
    const key = (current << 12) | k;
    const hit = dict.get(key);
    if (hit !== undefined) {
      current = hit;
      continue;
    }
    emit(current);
    if (nextCode < 4096) {
      dict.set(key, nextCode);
      nextCode += 1;
      // GIF 标准时序：解码端晚一步登记新表项 → 码宽须在 nextCode 达到 (1<<cs)+1 时才增长
      if (nextCode === (1 << codeSize) + 1 && codeSize < 12) codeSize += 1;
    } else {
      emit(clearCode); // 表满 → 清空重建
      dict.clear();
      nextCode = eoiCode + 1;
      codeSize = minCodeSize + 1;
    }
    current = k;
  }
  emit(current);
  emit(eoiCode);
  if (bits > 0) out.push(acc & 0xff);
  return out;
}

// 构造单帧静态 GIF；fill 为全局色表索引（0=黑 / 1=红）
function buildGif({ width, height, fill = 1 } = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`非法尺寸: ${width}×${height}`);
  }
  const header = Buffer.from('GIF89a', 'ascii');
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  lsd[4] = 0xf0; // 全局色表标志 | 颜色分辨率 7 | 色表尺寸 0 → 2 项
  lsd[5] = 0;    // 背景色
  lsd[6] = 0;    // 宽高比
  const gct = Buffer.from([0, 0, 0, 200, 60, 20]); // 黑 / 红
  const imgDesc = Buffer.alloc(10);
  imgDesc[0] = 0x2c;
  imgDesc.writeUInt16LE(width, 5);
  imgDesc.writeUInt16LE(height, 7);
  imgDesc[9] = 0; // 无局部色表、不交错
  const minCodeSize = 2;
  const lzw = lzwEncode(new Uint8Array(width * height).fill(fill), minCodeSize);
  const blocks = [];
  for (let off = 0; off < lzw.length; off += 255) {
    const chunk = lzw.slice(off, Math.min(off + 255, lzw.length));
    blocks.push(Buffer.from([chunk.length]), Buffer.from(chunk));
  }
  blocks.push(Buffer.from([0])); // 数据块终止
  return Buffer.concat([header, lsd, gct, imgDesc, Buffer.from([minCodeSize]), ...blocks, Buffer.from([0x3b])]);
}

module.exports = { buildGif, lzwEncode };

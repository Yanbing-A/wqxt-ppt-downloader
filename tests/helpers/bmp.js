/* 测试辅助：纯 JS 构造最小 BMP（24bit 未压缩，自下而上行序，零第三方依赖） */
'use strict';

function buildBmp({ width, height, fill = [200, 60, 20] } = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`非法尺寸: ${width}×${height}`);
  }
  const rowSize = Math.ceil((width * 3) / 4) * 4; // 4 字节对齐
  const pixelSize = rowSize * height;
  const buf = Buffer.alloc(54 + pixelSize);
  buf.write('BM', 0, 'ascii');        // BITMAPFILEHEADER
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);          // BITMAPINFOHEADER
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);           // planes
  buf.writeUInt16LE(24, 28);          // bpp
  buf.writeUInt32LE(0, 30);           // BI_RGB
  buf.writeUInt32LE(pixelSize, 34);
  for (let y = 0; y < height; y += 1) {
    const row = 54 + y * rowSize;
    for (let x = 0; x < width; x += 1) {
      const p = row + x * 3;
      buf[p] = fill[2];               // BGR
      buf[p + 1] = fill[1];
      buf[p + 2] = fill[0];
    }
  }
  return buf;
}

module.exports = { buildBmp };

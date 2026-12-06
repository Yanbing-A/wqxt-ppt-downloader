/* 测试辅助：纯 JS 构造 PNG / APNG 字节（零第三方依赖） */
'use strict';

const zlib = require('node:zlib');

/* ---------- CRC32（PNG chunk 校验用） ---------- */

let crcTable = null;
function getCrcTable() {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  return crcTable;
}

function crc32(buf) {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/* ---------- 像素工具 ---------- */

// 生成纯色 RGBA 像素数组
function solidRgba(width, height, [r, g, b, a = 255]) {
  const px = new Uint8Array(width * height * 4);
  for (let i = 0; i < px.length; i += 4) {
    px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a;
  }
  return px;
}

// 返回带一块矩形色块的像素副本（模拟版式相同、文字不同的页面）
function withRect(rgba, width, x0, y0, rectW, rectH, [r, g, b, a = 255]) {
  const out = Uint8Array.from(rgba);
  for (let y = y0; y < y0 + rectH; y += 1) {
    for (let x = x0; x < x0 + rectW; x += 1) {
      const i = (y * width + x) * 4;
      out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = a;
    }
  }
  return out;
}

/* ---------- PNG 编码 ---------- */

// 把 RGBA 像素行转成 PNG 扫描线（filter 0 + 每像素数据）
function scanlines(width, height, rgba, colorType) {
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter type: None
    for (let x = 0; x < width; x += 1) {
      const src = (y * width + x) * 4;
      const dst = y * (stride + 1) + 1 + x * bpp;
      raw[dst] = rgba[src];
      raw[dst + 1] = rgba[src + 1];
      raw[dst + 2] = rgba[src + 2];
      if (bpp === 4) raw[dst + 3] = rgba[src + 3];
    }
  }
  return raw;
}

function ihdr(width, height, colorType) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = 8;            // bit depth
  d[9] = colorType;    // 2=RGB 6=RGBA
  return chunk('IHDR', d);
}

function idat(raw) {
  return chunk('IDAT', zlib.deflateSync(raw));
}

// 构造 tEXt 块（可用于把 acTL 挤到 1024 字节之外等场景）
function textChunk(text) {
  return chunk('tEXt', Buffer.concat([Buffer.from('Comment\0', 'latin1'), Buffer.from(text, 'latin1')]));
}

// 构造普通 PNG；text 可选（附加 tEXt 元数据，模拟"不同编码/元数据"）
function buildPng({ width, height, rgba, colorType = 6, text = null, preChunks = [] }) {
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ihdr(width, height, colorType),
    ...preChunks
  ];
  if (text) parts.push(textChunk(text));
  parts.push(idat(scanlines(width, height, rgba, colorType)));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// 构造两帧 APNG（fcTL/fdAT 结构），用于动图检测与动图保护测试
function buildApng({ width, height, frames, preChunks = [] }) {
  const colorType = 6;

  function fctl(seq) {
    const d = Buffer.alloc(26);
    d.writeUInt32BE(seq, 0);
    d.writeUInt32BE(width, 4);
    d.writeUInt32BE(height, 8);
    d.writeUInt32BE(0, 12); // x_offset
    d.writeUInt32BE(0, 16); // y_offset
    d.writeUInt16BE(1, 20); // delay_num
    d.writeUInt16BE(10, 22); // delay_den
    d[24] = 0; // dispose_op
    d[25] = 0; // blend_op
    return chunk('fcTL', d);
  }

  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(frames.length, 0); // num_frames
  actl.writeUInt32BE(0, 4);             // num_plays

  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ihdr(width, height, colorType),
    ...preChunks,
    chunk('acTL', actl),
    fctl(0),
    idat(scanlines(width, height, frames[0], colorType))
  ];
  for (let i = 1; i < frames.length; i += 1) {
    const raw = scanlines(width, height, frames[i], colorType);
    const data = Buffer.alloc(4 + raw.length);
    data.writeUInt32BE(i + 1, 0); // fdAT 序列号
    raw.copy(data, 4);
    parts.push(fctl(i), chunk('fdAT', data));
  }
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// 构造规范的 RIFF/WebP 容器（chunks: [{ fourcc, payload }]）
function buildWebp(chunks, { riffSize = null } = {}) {
  const body = [];
  for (const { fourcc, payload } of chunks) {
    const head = Buffer.alloc(8);
    head.write(fourcc, 0, 'ascii');
    head.writeUInt32LE(payload.length, 4);
    body.push(head, payload, (payload.length & 1) ? Buffer.alloc(1) : Buffer.alloc(0));
  }
  const tail = Buffer.concat(body);
  const size = (riffSize === null) ? 4 + tail.length : riffSize;
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(size, 4);
  head.write('WEBP', 8, 'ascii');
  return Buffer.concat([head, tail]);
}

// 静态 WebP：VP8L 简化载荷
function staticWebp() {
  return buildWebp([{ fourcc: 'VP8L', payload: Buffer.from([0x2f, 0x00, 0x00, 0x00, 0x00]) }]);
}

// 动图 WebP：VP8X 标志字节 bit1（ANIM）置位
function animatedWebp() {
  return buildWebp([{ fourcc: 'VP8X', payload: Buffer.from([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0]) }]);
}

// 静态 WebP：VP8X 无动画位（附扩展元数据位）
function staticVp8xWebp() {
  return buildWebp([{ fourcc: 'VP8X', payload: Buffer.from([0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0]) }]);
}

// 构造 ISO-BMFF ftyp 框（major: 主品牌；compat: 兼容品牌数组）
function buildFtyp(major, compat = []) {
  const d = Buffer.concat([
    Buffer.from(major, 'ascii'),
    Buffer.alloc(4), // minor version
    ...compat.map((b) => Buffer.from(b, 'ascii'))
  ]);
  const out = Buffer.alloc(8 + d.length);
  out.writeUInt32BE(8 + d.length, 0);
  out.write('ftyp', 4, 'ascii');
  d.copy(out, 8);
  return out;
}

module.exports = {
  buildPng, buildApng, buildWebp, staticWebp, animatedWebp, staticVp8xWebp,
  buildFtyp, textChunk, solidRgba, withRect
};

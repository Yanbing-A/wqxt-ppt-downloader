/* 测试辅助：纯 JS 构造最小基线灰度 JPEG（零第三方依赖）
 * 固定 Annex K 亮度 Huffman 表 + 全 1 量化表，真实熵编码（不只是头部合法）。
 * buildJpeg({ width, height, fill = 128 }) → Buffer（有效 JPEG 字节） */
'use strict';

/* ---------- 标准 Annex K 亮度 Huffman 表 ---------- */

const DC_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const AC_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
const AC_VALS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
  0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
  0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16,
  0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
  0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
  0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
  0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
  0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
  0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
  0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
  0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa
];

// zigzag 顺序表：k → 光栅序号
const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63
];

/* ---------- Huffman 编码 ---------- */

function buildCodes(bits, vals) {
  const codes = new Map(); // symbol → { code, length }
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len += 1) {
    for (let i = 0; i < bits[len - 1]; i += 1) {
      codes.set(vals[k], { code, length: len });
      code += 1;
      k += 1;
    }
    code *= 2;
  }
  return codes;
}

const DC_CODES = buildCodes(DC_BITS, DC_VALS);
const AC_CODES = buildCodes(AC_BITS, AC_VALS);

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.n = 0;
  }

  write(code, length) {
    for (let i = length - 1; i >= 0; i -= 1) {
      this.acc = ((this.acc << 1) | ((code >>> i) & 1)) & 0xff;
      this.n += 1;
      if (this.n === 8) this.flush();
    }
  }

  flush() {
    if (this.n === 0) return;
    const byte = this.acc & 0xff;
    this.bytes.push(byte);
    if (byte === 0xff) this.bytes.push(0); // 0xFF 字节填充
    this.acc = 0;
    this.n = 0;
  }

  // 结束扫描：不完整字节按规范补 1
  finish() {
    while (this.n !== 0) this.write(1, 1);
    return Buffer.from(this.bytes);
  }
}

// 系数幅值类别：|c| 需要的位数（c=0 → 0；1→1, 2-3→2, 4-7→3 …）
function magCategory(value) {
  const abs = Math.abs(value);
  let s = 0;
  while (abs >= (1 << s)) s += 1;
  return s;
}

// DC/AC 系数的附加位：正数取低 s 位，负数取反码低 s 位
function writeExtraBits(bw, value, s) {
  const low = value < 0 ? (value - 1) & ((1 << s) - 1) : value & ((1 << s) - 1);
  bw.write(low, s);
}

/* ---------- FDCT（朴素实现，测试图很小） ---------- */

function fdct(block) {
  const PI16 = Math.PI / 16;
  const out = new Float64Array(64);
  for (let v = 0; v < 8; v += 1) {
    for (let u = 0; u < 8; u += 1) {
      let sum = 0;
      for (let y = 0; y < 8; y += 1) {
        for (let x = 0; x < 8; x += 1) {
          sum += block[y * 8 + x] * Math.cos((2 * x + 1) * u * PI16) * Math.cos((2 * y + 1) * v * PI16);
        }
      }
      const cu = u === 0 ? Math.SQRT1_2 : 1;
      const cv = v === 0 ? Math.SQRT1_2 : 1;
      out[v * 8 + u] = 0.25 * cu * cv * sum;
    }
  }
  return out;
}

// 编码一个 8×8 量化后的块（zigzag 顺序数组），返回新的 DC 预测值
function encodeBlock(bw, qz, prevDc) {
  const dc = qz[0];
  const diff = dc - prevDc;
  const s = magCategory(diff);
  const dcCode = DC_CODES.get(s);
  bw.write(dcCode.code, dcCode.length);
  if (s > 0) writeExtraBits(bw, diff, s);

  let end = 63;
  while (end >= 1 && qz[end] === 0) end -= 1; // 最后一个非零 AC 的 zigzag 位置
  let run = 0;
  for (let k = 1; k <= end; k += 1) {
    const c = qz[k];
    if (c === 0) {
      run += 1;
      continue;
    }
    while (run >= 16) {
      const zrl = AC_CODES.get(0xf0);
      bw.write(zrl.code, zrl.length);
      run -= 16;
    }
    const cat = magCategory(c);
    const acCode = AC_CODES.get((run << 4) | cat);
    bw.write(acCode.code, acCode.length);
    writeExtraBits(bw, c, cat);
    run = 0;
  }
  if (end < 63) {
    const eob = AC_CODES.get(0x00);
    bw.write(eob.code, eob.length);
  }
  return dc;
}

function encodeScan(width, height, fill) {
  const blocksX = Math.ceil(width / 8);
  const blocksY = Math.ceil(height / 8);
  const bw = new BitWriter();
  let prevDc = 0;
  // 均匀填充图：每块内容一致（边缘块无需特殊填充）
  const shifted = new Float64Array(64).fill(fill - 128);
  const freq = fdct(shifted);
  const qz = new Int32Array(64);
  for (let k = 0; k < 64; k += 1) qz[k] = Math.round(freq[ZIGZAG[k]]); // 全 1 量化表 → 仅取整
  for (let by = 0; by < blocksY; by += 1) {
    for (let bx = 0; bx < blocksX; bx += 1) {
      prevDc = encodeBlock(bw, qz, prevDc);
    }
  }
  return bw.finish();
}

/* ---------- JPEG 组装 ---------- */

function buildJpeg({ width, height, fill = 128 } = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width > 65535 || height > 65535) {
    throw new Error(`非法尺寸: ${width}×${height}`);
  }
  const u16 = (v) => Buffer.from([(v >> 8) & 0xff, v & 0xff]);
  const marker = (m, payload) => Buffer.concat([Buffer.from([0xff, m]), payload]);

  const parts = [Buffer.from([0xff, 0xd8])]; // SOI
  const app0 = Buffer.concat([u16(16), Buffer.from('JFIF\0', 'latin1'), Buffer.from([1, 1, 0, 0, 1, 0, 1, 0, 0])]);
  parts.push(marker(0xe0, app0)); // APP0 JFIF v1.1
  const dqt = Buffer.concat([u16(67), Buffer.from([0x00]), Buffer.alloc(64, 1)]);
  parts.push(marker(0xdb, dqt)); // DQT：全 1，不做量化
  const sof = Buffer.concat([u16(11), Buffer.from([0x08]), u16(height), u16(width), Buffer.from([0x01, 0x01, 0x11, 0x00])]);
  parts.push(marker(0xc0, sof)); // SOF0：8bit 灰度 1 分量无降采样
  const dhtDc = Buffer.concat([u16(2 + 1 + 16 + DC_VALS.length), Buffer.from([0x00]), Buffer.from(DC_BITS), Buffer.from(DC_VALS)]);
  const dhtAc = Buffer.concat([u16(2 + 1 + 16 + AC_VALS.length), Buffer.from([0x10]), Buffer.from(AC_BITS), Buffer.from(AC_VALS)]);
  parts.push(marker(0xc4, dhtDc), marker(0xc4, dhtAc)); // DHT DC/AC
  const sos = Buffer.concat([u16(8), Buffer.from([0x01, 0x01, 0x00, 0x00, 0x3f, 0x00])]);
  parts.push(marker(0xda, sos)); // SOS
  parts.push(encodeScan(width, height, fill));
  parts.push(Buffer.from([0xff, 0xd9])); // EOI
  return Buffer.concat(parts);
}

// 在 JPEG 头部注入 EXIF APP1（orientation 标签），模拟带方向的图片
function withExifOrientation(jpeg, orientation) {
  const tiff = new Uint8Array(26);
  const dv = new DataView(tiff.buffer);
  tiff.set([0x4d, 0x4d, 0x00, 0x2a], 0); // 'MM' 大端 + 0x002A
  dv.setUint32(4, 8);                    // IFD0 偏移
  dv.setUint16(8, 1);                    // IFD0 条目数
  dv.setUint16(10, 0x0112);              // Orientation 标签
  dv.setUint16(12, 3);                   // 类型 SHORT
  dv.setUint32(14, 1);                   // 数量
  dv.setUint16(18, orientation);         // 值
  const payload = new Uint8Array(32);
  payload.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0); // 'Exif\0\0'
  payload.set(tiff, 6);
  const app1 = new Uint8Array(4 + payload.length);
  app1.set([0xff, 0xe1], 0);
  app1[2] = (payload.length + 2) >> 8;
  app1[3] = (payload.length + 2) & 0xff;
  app1.set(payload, 4);
  const out = new Uint8Array(jpeg.length + app1.length);
  out.set(jpeg.subarray(0, 2), 0);   // SOI
  out.set(app1, 2);
  out.set(jpeg.subarray(2), 2 + app1.length);
  return out;
}

module.exports = { buildJpeg, withExifOrientation };

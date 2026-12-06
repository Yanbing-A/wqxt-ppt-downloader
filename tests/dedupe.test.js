/* 保守去重自动化测试：node tests/dedupe.test.js（零依赖，node:test 内置框架）
 *
 * 覆盖任务要求的全部用例：
 *  1. 字节相同、URL/文件名不同 → 去重
 *  2. 不同编码、解码像素相同 → 去重
 *  3. 同 URL、内容不同 → 保留
 *  4. 同尺寸、像素不同 → 保留
 *  5. 版式相似、文字不同 → 保留
 *  6. 渐进式翻页（各版本像素不同）→ 全部保留
 *  7. 像素提取失败 → 保留
 *  8. 哈希失败 → 保留
 *  9. 动图帧不同 → 保留（不做第一帧比对）
 * 10. 多张完全相同 → 保留首次出现
 * 11. 混合重复与唯一页 → 保持正确顺序
 * 另附 SHA-256 标准向量与动图检测单元测试。 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createSlideDeduper,
  looksAnimated,
  sha256OfParts,
  pngHasAcTL,
  defaultDecodePixels
} = require('../dedupe.js');
const {
  buildPng, buildApng, buildWebp, staticWebp, animatedWebp, staticVp8xWebp,
  buildFtyp, textChunk, solidRgba, withRect
} = require('./helpers/png.js');
const { decodePngFirstFrame } = require('./helpers/png-decode.js');

// Node 下注入纯 JS PNG 解码器，替代浏览器的 createImageBitmap 实现
function makeDeduper(options = {}) {
  return createSlideDeduper({
    decodePixels: async (bytes) => decodePngFirstFrame(Buffer.from(bytes)),
    ...options
  });
}

const W = 48;
const H = 32;
const WHITE = [240, 244, 250, 255];
const BLUE = [43, 108, 176, 255];
const DARK = [30, 41, 59, 255];

function png(rgba, extra = {}) {
  return Uint8Array.from(buildPng({ width: W, height: H, rgba, ...extra }));
}

function assertKept(verdict, reason = null) {
  assert.equal(verdict.keep, true, `应保留：${JSON.stringify(verdict)}`);
  if (reason) assert.equal(verdict.reason, reason);
}

function assertDup(verdict, reason) {
  assert.equal(verdict.keep, false, `应去重：${JSON.stringify(verdict)}`);
  assert.equal(verdict.reason, reason);
}

/* ---------- SHA-256 正确性（Web Crypto 原生实现，FIPS 标准向量 + node:crypto 交叉验证） ---------- */

test('SHA-256 标准向量：空输入', async () => {
  assert.equal(
    await sha256OfParts([]),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  );
});

test('SHA-256 标准向量：abc', async () => {
  assert.equal(
    await sha256OfParts([Uint8Array.from(Buffer.from('abc'))]),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
});

test('SHA-256 标准向量：跨块消息', async () => {
  assert.equal(
    await sha256OfParts([Uint8Array.from(Buffer.from('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'))]),
    '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
  );
});

test('SHA-256 标准向量：100 万个 a（跨段拼接与整体一致）', async () => {
  const parts = [];
  for (let i = 0; i < 100; i += 1) parts.push(Uint8Array.from(Buffer.alloc(10000, 97)));
  assert.equal(
    await sha256OfParts(parts),
    'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0'
  );
  // 多段输入与单段输入等价
  const single = new Uint8Array(1000000).fill(97);
  assert.equal(await sha256OfParts([single]), await sha256OfParts(parts));
});

test('SHA-256（Web Crypto）与 node:crypto 交叉验证', async () => {
  const crypto = require('node:crypto');
  const ref = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
  const sizes = [0, 1, 55, 56, 57, 63, 64, 65, 127, 128, 255, 4096];
  for (const size of sizes) {
    const buf = Buffer.alloc(size, size & 0xff);
    assert.equal(await sha256OfParts([new Uint8Array(buf)]), ref(buf), `长度 ${size}`);
    if (size >= 2) {
      const m2 = await sha256OfParts([
        new Uint8Array(buf.subarray(0, 1)),
        new Uint8Array(buf.subarray(1, size - 1)),
        new Uint8Array(buf.subarray(size - 1))
      ]);
      assert.equal(m2, ref(buf), `长度 ${size}（三段拼接）`);
    }
  }
});

/* ---------- 动图检测 ---------- */

test('动图检测：GIF 签名（GIF87a/GIF89a）按动图处理', () => {
  assert.equal(looksAnimated(Uint8Array.from(Buffer.from('GIF89a' + '\0'.repeat(20))), 'image/gif'), true);
  assert.equal(looksAnimated(Uint8Array.from(Buffer.from('GIF87a' + '\0'.repeat(20))), ''), true);
  // MIME 声称 gif 但字节不是 GIF → 签名未知 → 保守按动图
  assert.equal(looksAnimated(Uint8Array.from(Buffer.from('not-a-gif-at-all')), 'image/gif'), true);
});

test('动图检测：WebP 按 RIFF 结构与 VP8X 动画位判断', () => {
  assert.equal(looksAnimated(animatedWebp(), 'image/webp'), true);   // VP8X ANIM 位
  assert.equal(looksAnimated(staticVp8xWebp(), 'image/webp'), false); // VP8X 无动画位
  assert.equal(looksAnimated(staticWebp(), 'image/webp'), false);    // 纯 VP8L → 静态
});

test('动图检测：RIFF 结构损坏 → 保守按动图', () => {
  // 声明的 RIFF 尺寸超过实际数据
  const oversized = staticWebp();
  oversized.writeUInt32LE(0xffff, 4);
  assert.equal(looksAnimated(oversized, 'image/webp'), true);
  // VP8X 块声明长度超出数据末尾
  const truncated = Buffer.from(animatedWebp());
  const cut = truncated.subarray(0, 16); // 截断 VP8X 载荷
  assert.equal(looksAnimated(Uint8Array.from(cut), 'image/webp'), true);
});

/* AVIF/HEIF 等 ISO-BMFF 容器：当前解析器只读 ftyp 品牌，品牌不足以证明静态安全
 * （容器内仍可能携带动画序列），因此一律保守按可能动图处理，跳过像素级比对。 */
test('动图检测：AVIF/ISO-BMFF 一律保守按可能动图处理', () => {
  const avis = Buffer.concat([buildFtyp('avis', ['avif', 'mif1']), Buffer.alloc(64)]);
  const avif = Buffer.concat([buildFtyp('avif', ['mif1']), Buffer.alloc(64)]);
  const avifCompatAvis = Buffer.concat([buildFtyp('mif1', ['avis']), Buffer.alloc(64)]);
  const unknownBrand = Buffer.concat([buildFtyp('heic', ['mif1']), Buffer.alloc(64)]);
  assert.equal(looksAnimated(Uint8Array.from(avis), 'image/avif'), true);
  assert.equal(looksAnimated(Uint8Array.from(avif), 'image/avif'), true, 'avif 品牌也不得判定为静态');
  assert.equal(looksAnimated(Uint8Array.from(avifCompatAvis), 'image/avif'), true);
  assert.equal(looksAnimated(Uint8Array.from(unknownBrand), 'image/avif'), true);
  // ftyp 框尺寸字段损坏
  const corrupt = Buffer.from(avif);
  corrupt.writeUInt32BE(4, 0);
  assert.equal(looksAnimated(Uint8Array.from(corrupt), 'image/avif'), true);
  // MIME 声称 avif 但字节不是 BMFF → 签名未知 → 保守
  assert.equal(looksAnimated(Uint8Array.from(Buffer.from('not-bmff')), 'image/avif'), true);
});

test('动图检测：APNG 按 acTL 块判断，普通 PNG 为静态（完整块解析）', () => {
  const px = solidRgba(4, 4, WHITE);
  const apng = Uint8Array.from(buildApng({ width: 4, height: 4, frames: [px, px] }));
  const pngStatic = Uint8Array.from(buildPng({ width: 4, height: 4, rgba: px }));
  assert.equal(looksAnimated(apng, 'image/png'), true);
  assert.equal(pngHasAcTL(Uint8Array.from(apng)), true);
  assert.equal(looksAnimated(pngStatic, 'image/png'), false);
  assert.equal(pngHasAcTL(Uint8Array.from(pngStatic)), false);
});

/* 回归：合法 APNG 的 acTL 之前可以有任意数量的辅助块（如大段 tEXt 元数据），
 * acTL 因此落到 1024 字节之外——检测不得依赖固定字节窗口。 */
test('动图检测：acTL 位于 1024 字节之外（大辅助块在前）仍能识别为 APNG', () => {
  const f1 = solidRgba(4, 4, WHITE);
  const f2 = withRect(f1, 4, 0, 0, 2, 2, DARK);
  const bigMeta = textChunk('metadata'.repeat(300)); // 约 2.4KB 的 tEXt
  const apng = Uint8Array.from(buildApng({
    width: 4, height: 4, frames: [f1, f2], preChunks: [bigMeta]
  }));
  const acTLOffset = Buffer.from(apng).indexOf('acTL', 8, 'latin1');
  assert.ok(acTLOffset > 1024, `前置条件：acTL 应在 1024 字节之外（实际偏移 ${acTLOffset}）`);
  assert.equal(pngHasAcTL(apng), true, '块解析应找到 acTL');
  assert.equal(looksAnimated(apng, 'image/png'), true, '应识别为动图');
  // 去重层面：该 APNG 不做像素比对（首帧相同也不与静态图合并）
  const staticSameFirstFrame = Uint8Array.from(buildPng({ width: 4, height: 4, rgba: f1 }));
  return (async () => {
    const deduper = makeDeduper();
    const v1 = await deduper.consider({ bytes: apng, mime: 'image/png' });
    const v2 = await deduper.consider({ bytes: staticSameFirstFrame, mime: 'image/png' });
    assertKept(v1, 'unique-byte-only'); // APNG 跳过像素比对，只登记字节哈希
    assertKept(v2);
    assert.notEqual(v2.reason, 'pixel-identical', '动图不得按第一帧与静态图合并');
  })();
});

test('动图检测：PNG 结构损坏 → 保守按动图', () => {
  const px = solidRgba(4, 4, WHITE);
  // 块长度字段声明越界
  const corruptLength = Buffer.from(buildPng({ width: 4, height: 4, rgba: px }));
  corruptLength.writeUInt32BE(0xffffffff, 8); // IHDR length 字段
  assert.equal(looksAnimated(Uint8Array.from(corruptLength), 'image/png'), true);
  // 块序列被截断（无 IEND）
  const full = Buffer.from(buildPng({ width: 4, height: 4, rgba: px }));
  const truncated = Uint8Array.from(full.subarray(0, full.length - 12)); // 截掉 IEND
  assert.equal(looksAnimated(truncated, 'image/png'), true);
  // 签名不完整
  assert.equal(looksAnimated(Uint8Array.from(full.subarray(0, 4)), 'image/png'), true);
});

test('动图检测：MIME 与签名冲突时不按静态处理', () => {
  const jpegBytes = Uint8Array.from(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]));
  const px = solidRgba(4, 4, WHITE);
  const pngBytes = Uint8Array.from(buildPng({ width: 4, height: 4, rgba: px }));
  assert.equal(looksAnimated(jpegBytes, 'image/jpeg'), false);  // 一致 → 静态
  assert.equal(looksAnimated(jpegBytes, ''), false);            // 无 MIME → 按签名
  assert.equal(looksAnimated(jpegBytes, 'application/octet-stream'), false); // 通用类型不算冲突
  assert.equal(looksAnimated(jpegBytes, 'image/gif'), true);    // 冲突 → 保守
  assert.equal(looksAnimated(jpegBytes, 'image/png'), true);    // 冲突 → 保守
  assert.equal(looksAnimated(pngBytes, 'image/jpeg'), true);    // 冲突 → 保守
  assert.equal(looksAnimated(pngBytes, 'image/png'), false);    // 一致且结构静态
});

test('动图检测：未知/损坏字节一律保守按动图（无论 MIME 声称什么）', () => {
  const junk = Uint8Array.from(Buffer.from('whatever-bytes'));
  assert.equal(looksAnimated(junk, 'application/octet-stream'), true);
  assert.equal(looksAnimated(junk, 'image/avif'), true);
  assert.equal(looksAnimated(junk, 'image/svg+xml'), true);
  assert.equal(looksAnimated(junk, 'image/jpeg'), true);
  assert.equal(looksAnimated(junk, 'image/bmp'), true);
});

test('动图检测：JPEG/BMP 签名一致时为静态；SVG/AVIF 声称按保守处理', () => {
  const jpegBytes = Uint8Array.from(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]));
  const bmpBytes = Uint8Array.from(Buffer.from('BM\x36\x00\x00\x00\x00\x00\x00\x00'));
  assert.equal(looksAnimated(jpegBytes, 'image/jpg'), false);
  assert.equal(looksAnimated(bmpBytes, 'image/bmp'), false);
  assert.equal(looksAnimated(Uint8Array.from(Buffer.from('<?xml version="1.0"?><svg/>')), 'image/svg+xml'), true);
});

/* ---------- 用例 1：字节相同、URL/文件名不同 → 去重 ---------- */

test('字节相同、URL/文件名不同 → 去重', async () => {
  const deduper = makeDeduper();
  const a = png(solidRgba(W, H, BLUE));
  const v1 = await deduper.consider({ bytes: a, mime: 'image/png', name: 'slide-001.png', url: 'https://x/a.png' });
  const v2 = await deduper.consider({ bytes: a, mime: 'image/png', name: '其他名字.png', url: 'https://x/b.png?v=2' });
  assertKept(v1);
  assertDup(v2, 'byte-identical');
  assert.equal(v2.first, v1.index);
});

/* ---------- 用例 2：不同编码、解码像素相同 → 去重 ---------- */

test('不同编码/元数据、解码像素相同 → 去重', async () => {
  const deduper = makeDeduper();
  const px = solidRgba(W, H, BLUE);
  const rgbaVersion = png(px);                                        // RGBA 编码
  const rgbVersion = Uint8Array.from(buildPng({ width: W, height: H, rgba: px, colorType: 2 })); // RGB 编码
  const withMeta = png(px, { text: 'exported-by-tool' });             // 附加 tEXt 元数据

  const v1 = await deduper.consider({ bytes: rgbaVersion, mime: 'image/png' });
  const v2 = await deduper.consider({ bytes: rgbVersion, mime: 'image/png' });
  const v3 = await deduper.consider({ bytes: withMeta, mime: 'image/png' });

  assertKept(v1);
  assertDup(v2, 'pixel-identical');
  assertDup(v3, 'pixel-identical');
  assert.notEqual(Buffer.from(rgbaVersion).equals(Buffer.from(rgbVersion)), true, '两个文件字节应确实不同');
});

/* ---------- 用例 3：同 URL、内容不同 → 保留两张 ---------- */

test('同 URL、内容不同 → 保留两张', async () => {
  const deduper = makeDeduper();
  const url = 'https://x/slide.png';
  const first = png(solidRgba(W, H, BLUE));
  const second = png(solidRgba(W, H, DARK)); // 同地址、内容已更新
  assertKept(await deduper.consider({ bytes: first, mime: 'image/png', url }));
  assertKept(await deduper.consider({ bytes: second, mime: 'image/png', url }));
});

/* ---------- 用例 4：同尺寸、像素不同 → 保留两张 ---------- */

test('同尺寸、像素不同 → 保留两张', async () => {
  const deduper = makeDeduper();
  assertKept(await deduper.consider({ bytes: png(solidRgba(W, H, BLUE)), mime: 'image/png' }));
  assertKept(await deduper.consider({ bytes: png(solidRgba(W, H, DARK)), mime: 'image/png' }));
});

/* ---------- 用例 5：版式相似、文字不同 → 保留两张 ---------- */

test('版式相似、文字不同（仅小块像素不同）→ 保留两张', async () => {
  const deduper = makeDeduper();
  const base = solidRgba(W, H, WHITE);
  const withTitle = withRect(base, W, 4, 4, 30, 8, DARK);   // 模拟标题文字
  const withTitle2 = withRect(base, W, 4, 4, 30, 8, BLUE);  // 同位置不同文字
  const onePixelOff = withRect(base, W, 20, 15, 1, 1, DARK); // 仅 1 个像素不同也不算重复

  const first = png(base);
  assertKept(await deduper.consider({ bytes: first, mime: 'image/png' }));
  assertKept(await deduper.consider({ bytes: png(withTitle), mime: 'image/png' }));
  assertKept(await deduper.consider({ bytes: png(withTitle2), mime: 'image/png' }));
  assertKept(await deduper.consider({ bytes: png(onePixelOff), mime: 'image/png' }));
});

/* ---------- 用例 6：渐进式翻页 → 全部保留 ---------- */

test('渐进式翻页（各版本像素不同）→ 全部保留', async () => {
  const deduper = makeDeduper();
  const v1 = solidRgba(W, H, WHITE);
  const v2 = withRect(v1, W, 4, 4, 30, 8, DARK);      // 新增一行要点
  const v3 = withRect(v2, W, 4, 14, 30, 8, DARK);     // 再新增一行要点

  assertKept(await deduper.consider({ bytes: png(v1), mime: 'image/png' }));
  assertKept(await deduper.consider({ bytes: png(v2), mime: 'image/png' }));
  assertKept(await deduper.consider({ bytes: png(v3), mime: 'image/png' }));
});

/* ---------- 用例 7：像素提取失败 → 保留 ---------- */

test('像素提取失败 → 保留图片（且不影响后续比对）', async () => {
  const deduper = makeDeduper();
  const junk = Uint8Array.from(Buffer.from('这不是一张图片'));
  assertKept(await deduper.consider({ bytes: junk, mime: 'image/png' }), 'unique-byte-only');

  // 失败的图保留后，后续正常的像素级重复仍能被发现
  const px = solidRgba(W, H, BLUE);
  assertKept(await deduper.consider({ bytes: png(px), mime: 'image/png' }));
  const rgbAgain = Uint8Array.from(buildPng({ width: W, height: H, rgba: px, colorType: 2 }));
  assertDup(await deduper.consider({ bytes: rgbAgain, mime: 'image/png' }), 'pixel-identical');
  // 与坏数据字节相同的再次出现，仍按字节级去重（字节相同即可证明）
  assertDup(await deduper.consider({ bytes: junk, mime: 'image/png' }), 'byte-identical');
});

/* ---------- 回归：像素级排除必须同时登记字节哈希 ----------
 * A 保留；B 与 A 像素相同但编码不同 → 像素级排除；B 再次出现且此时解码暂时失败：
 * 第三次出现必须仍按字节级排除（字节哈希已在排除时登记，且指向首次保留的 A）。 */
test('像素级排除的图再次出现（解码失败）→ 仍按字节级排除', async () => {
  const W2 = 8;
  const H2 = 8;
  const px = solidRgba(W2, H2, BLUE);
  const A = Uint8Array.from(buildPng({ width: W2, height: H2, rgba: px }));                                 // RGBA 编码，保留
  const B = Uint8Array.from(buildPng({ width: W2, height: H2, rgba: px, colorType: 2 })); // RGB 编码

  let decodeCalls = 0;
  const deduper = createSlideDeduper({
    decodePixels: async (bytes) => {
      decodeCalls += 1;
      if (decodeCalls >= 3) throw new Error('解码暂时失败'); // 第三次调用起失败
      return decodePngFirstFrame(Buffer.from(bytes));
    }
  });

  const v1 = await deduper.consider({ bytes: A, mime: 'image/png' });
  const v2 = await deduper.consider({ bytes: B, mime: 'image/png' });
  const v3 = await deduper.consider({ bytes: B, mime: 'image/png' });

  assertKept(v1);
  assertDup(v2, 'pixel-identical');
  assertDup(v3, 'byte-identical', '解码失败时不得退回"保留"');
  assert.equal(v3.first, v1.index, '去重映射必须指向首次保留的 A，而非被排除的 B');
  assert.equal(decodeCalls, 2, '字节级命中应短路，不再触发第三次解码');
});

/* ---------- 回归：半透明像素跳过像素级比对 ----------
 * 画布预乘往返的无损性未经浏览器实测验证，含非完全不透明像素的图一律只做字节级比对。 */
test('含半透明像素的图 → 跳过像素级比对（字节级不受影响）', async () => {
  const translucent = solidRgba(W, H, [255, 0, 0, 128]);
  const samePixelsOtherEncoding = Uint8Array.from(buildPng({
    width: W, height: H, rgba: translucent, text: 'other-encoder'
  })); // 解码像素完全相同，仅元数据不同

  const deduper = makeDeduper();
  const v1 = await deduper.consider({ bytes: png(translucent), mime: 'image/png' });
  const v2 = await deduper.consider({ bytes: samePixelsOtherEncoding, mime: 'image/png' });

  assertKept(v1, 'unique-byte-only');
  assertKept(v2, 'unique-byte-only');
  assert.notEqual(v2.reason, 'pixel-identical', '半透明图不得做像素级合并');
  // 字节级仍生效：相同字节再次出现 → 排除
  const v3 = await deduper.consider({ bytes: png(translucent), mime: 'image/png' });
  assertDup(v3, 'byte-identical');
});

/* ---------- 用例 8：哈希失败 → 保留 ---------- */

test('哈希失败 → 保留图片', async () => {
  const deduper = makeDeduper({
    hashBytes: async () => { throw new Error('哈希服务不可用'); }
  });
  const a = png(solidRgba(W, H, BLUE));
  const b = png(solidRgba(W, H, DARK));
  assertKept(await deduper.consider({ bytes: a, mime: 'image/png' }), 'hash-failed');
  assertKept(await deduper.consider({ bytes: a, mime: 'image/png' }), 'hash-failed'); // 相同字节也保留
  assertKept(await deduper.consider({ bytes: b, mime: 'image/png' }), 'hash-failed');
});

/* ---------- 用例 9：动图帧不同 → 保留（不做第一帧比对） ---------- */

test('动图帧不同 → 保留两张（首帧像素相同也不去重）', async () => {
  const deduper = makeDeduper();
  const frameA = solidRgba(8, 8, BLUE);
  const frameB = withRect(solidRgba(8, 8, BLUE), 8, 0, 0, 4, 4, DARK); // 第二帧不同
  const apng1 = Uint8Array.from(buildApng({ width: 8, height: 8, frames: [frameA, frameB] }));
  const apng2 = Uint8Array.from(buildApng({ width: 8, height: 8, frames: [frameA, frameA] })); // 首帧相同、第二帧不同

  assert.notEqual(Buffer.from(apng1).equals(Buffer.from(apng2)), true);
  const v1 = await deduper.consider({ bytes: apng1, mime: 'image/png' });
  const v2 = await deduper.consider({ bytes: apng2, mime: 'image/png' });
  assertKept(v1);
  assertKept(v2);
  assert.equal(v2.reason, 'unique-byte-only', '动图只做字节级比对');
});

test('字节完全相同的动图 → 去重（同一文件即同一动画）', async () => {
  const deduper = makeDeduper();
  const frames = [solidRgba(8, 8, BLUE), solidRgba(8, 8, DARK)];
  const apng = Uint8Array.from(buildApng({ width: 8, height: 8, frames }));
  assertKept(await deduper.consider({ bytes: apng, mime: 'image/png' }));
  assertDup(await deduper.consider({ bytes: apng, mime: 'image/png' }), 'byte-identical');
});

/* ---------- 用例 10：多张完全相同 → 保留首次出现 ---------- */

test('多张完全相同 → 只保留首次出现', async () => {
  const deduper = makeDeduper();
  const same = png(solidRgba(W, H, BLUE));
  const v1 = await deduper.consider({ bytes: same, mime: 'image/png' });
  const v2 = await deduper.consider({ bytes: same, mime: 'image/png' });
  const v3 = await deduper.consider({ bytes: same, mime: 'image/png' });
  assertKept(v1);
  assertDup(v2, 'byte-identical');
  assertDup(v3, 'byte-identical');
  assert.equal(v2.first, v1.index);
  assert.equal(v3.first, v1.index);
});

/* ---------- 用例 11：混合重复与唯一页 → 保持正确顺序 ---------- */

test('混合重复与唯一页 → 按首次出现顺序保留', async () => {
  const deduper = makeDeduper();
  const A = png(solidRgba(W, H, BLUE));
  const B = Uint8Array.from(buildPng({ width: W, height: H, rgba: solidRgba(W, H, BLUE), colorType: 2 })); // 与 A 像素相同、编码不同
  const C = png(solidRgba(W, H, WHITE));
  const D = png(withRect(solidRgba(W, H, WHITE), W, 0, 0, 10, 10, DARK)); // 唯一

  // 播放顺序：A, B(=A), C, A(重复), D, C(重复)
  const sequence = [
    { bytes: A, mime: 'image/png' },
    { bytes: B, mime: 'image/png' },
    { bytes: C, mime: 'image/png' },
    { bytes: A, mime: 'image/png' },
    { bytes: D, mime: 'image/png' },
    { bytes: C, mime: 'image/png' }
  ];
  const verdicts = [];
  for (const entry of sequence) verdicts.push(await deduper.consider(entry));

  const kept = sequence.filter((_, i) => verdicts[i].keep).map((entry) => entry.bytes);
  assert.deepEqual(kept, [A, C, D], '应按首次出现顺序保留 A、C、D');
  assert.equal(verdicts[1].reason, 'pixel-identical', 'B 应与 A 像素级去重');
  assert.equal(verdicts[3].reason, 'byte-identical');
  assert.equal(verdicts[5].reason, 'byte-identical');
  assert.deepEqual(verdicts.filter((v) => v.keep).map((v) => v.index), [1, 3, 5], '保留项序号与首次出现位置一致');
});

/* ---------- 导出会话隔离 ---------- */

test('独立导出会话不共享去重状态', async () => {
  const same = png(solidRgba(W, H, BLUE));
  // 每次导出（下载/截图）都会新建独立的去重器，互不感知
  const session1 = makeDeduper();
  const session2 = makeDeduper();
  assertKept(await session1.consider({ bytes: same, mime: 'image/png' }));
  assertDup(await session1.consider({ bytes: same, mime: 'image/png' }), 'byte-identical');
  assertKept(await session2.consider({ bytes: same, mime: 'image/png' }));
});

/* ---------- 超大图守卫前置（mock createImageBitmap / OffscreenCanvas） ----------
 * 证明：解码后立即拦截超大图，不创建画布、不提取像素；bitmap.close() 在成功/失败路径均执行。 */

// 临时替换全局解码 API，结束后恢复（仅本测试文件进程内生效）
function withMockedDecoderApi(fakeBitmap, calls) {
  const prev = {
    Blob: globalThis.Blob,
    createImageBitmap: globalThis.createImageBitmap,
    OffscreenCanvas: globalThis.OffscreenCanvas
  };
  globalThis.Blob = class Blob { constructor() {} };
  globalThis.createImageBitmap = async () => {
    calls.bitmap += 1;
    return fakeBitmap;
  };
  globalThis.OffscreenCanvas = class OffscreenCanvas {
    constructor() { calls.canvas += 1; }
    getContext() {
      return {
        drawImage() {},
        getImageData: () => {
          calls.getImageData += 1;
          return { data: new Uint8ClampedArray(4) };
        }
      };
    }
  };
  return () => {
    globalThis.Blob = prev.Blob;
    globalThis.createImageBitmap = prev.createImageBitmap;
    globalThis.OffscreenCanvas = prev.OffscreenCanvas;
  };
}

test('超大图：不创建画布、不取像素，bitmap.close() 在拦截路径执行', async () => {
  const calls = { bitmap: 0, canvas: 0, getImageData: 0, closed: 0 };
  // 5000×5000 = 25MP > 16MP 上限
  const restore = withMockedDecoderApi({ width: 5000, height: 5000, close: () => { calls.closed += 1; } }, calls);
  try {
    await assert.rejects(
      () => defaultDecodePixels(new Uint8Array(16), 'image/png'),
      /超出像素比对上限/
    );
    assert.equal(calls.bitmap, 1, '应先解码以获取尺寸');
    assert.equal(calls.canvas, 0, '超大图不得创建 OffscreenCanvas');
    assert.equal(calls.getImageData, 0, '超大图不得调用 getImageData');
    assert.equal(calls.closed, 1, 'bitmap.close() 必须执行');
  } finally {
    restore();
  }
});

test('尺寸合规图：正常提取像素，bitmap.close() 在成功路径执行', async () => {
  const calls = { bitmap: 0, canvas: 0, getImageData: 0, closed: 0 };
  const restore = withMockedDecoderApi({ width: 8, height: 8, close: () => { calls.closed += 1; } }, calls);
  try {
    const pixels = await defaultDecodePixels(new Uint8Array(16), 'image/png');
    assert.equal(pixels.width, 8);
    assert.equal(pixels.height, 8);
    assert.equal(calls.canvas, 1, '合规图应创建画布');
    assert.equal(calls.getImageData, 1, '合规图应提取像素');
    assert.equal(calls.closed, 1, 'bitmap.close() 必须执行');
  } finally {
    restore();
  }
});

test('超大图在去重流程中按保守兜底保留（不误删）', async () => {
  const d = makeDeduper({
    decodePixels: async () => { throw new Error('图片超出像素比对上限'); } // 模拟守卫拦截
  });
  const v = await d.consider({ bytes: png(solidRgba(W, H, BLUE)), mime: 'image/png' });
  assertKept(v, 'unique-byte-only'); // 字节级仍登记，图片保留
});

/* ---------- 边界情况 ---------- */

test('空字节 / 非法输入 → 保留', async () => {
  const deduper = makeDeduper();
  assertKept(await deduper.consider({ bytes: new Uint8Array(0), mime: 'image/png' }), 'no-bytes');
  assertKept(await deduper.consider({ mime: 'image/png' }), 'no-bytes');
  assertKept(await deduper.consider(null), 'no-bytes');
});

test('带透明通道的像素比对：alpha 不同视为不同', async () => {
  const deduper = makeDeduper();
  const opaque = solidRgba(8, 8, [255, 0, 0, 255]);
  const translucent = solidRgba(8, 8, [255, 0, 0, 128]);
  assertKept(await deduper.consider({ bytes: png(opaque), mime: 'image/png' }));
  assertKept(await deduper.consider({ bytes: png(translucent), mime: 'image/png' }));
  // alpha 也相同才去重
  assertDup(await deduper.consider({ bytes: png(opaque), mime: 'image/png' }), 'byte-identical');
});

/* 图片转换模块测试：node tests/pdf-image.test.js
 *
 * 分类/扫描/直嵌判定/EXIF/兜底/失败路径全部走真实 pdf-image.js 代码；
 * 浏览器解码与画布编码通过 deps 注入（Node 无 createImageBitmap/Canvas），
 * 真实解码路径由 Edge 浏览器 harness 验证（tests/browser/harness.js）。 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
require('../dedupe.js'); // detectSignature / looksAnimated（pdf-image 默认依赖）
const ImageToPdf = require('../pdf-image.js');
const { buildJpeg, withExifOrientation } = require('./helpers/jpeg.js');
const { buildGif } = require('./helpers/gif.js');
const { buildBmp } = require('./helpers/bmp.js');
const { buildPng, solidRgba } = require('./helpers/png.js');

// 注入的画布替代：记录 close()/drawImage()，编码为指定尺寸的合成 PNG
function makeDeps(width = 80, height = 60) {
  const state = { closed: 0, drawCalls: 0 };
  return {
    state,
    deps: {
      decodeBitmap: async () => ({
        width,
        height,
        drawImage: () => {
          state.drawCalls += 1;
        },
        close: () => {
          state.closed += 1;
        }
      }),
      // 合同与浏览器默认编码一致：绘制到画布 → 输出 PNG 字节
      encodePng: async (drawable) => {
        drawable.drawImage(null);
        return Uint8Array.from(
          buildPng({ width: drawable.width, height: drawable.height, rgba: solidRgba(drawable.width, drawable.height, [9, 9, 9, 255]) })
        );
      }
    }
  };
}

const u8 = (buf) => Uint8Array.from(buf);

/* ---------- 字节扫描 ---------- */

test('scanJpeg：解析尺寸/SOF，无 EXIF 时 orientation=1', () => {
  const info = ImageToPdf.scanJpeg(u8(buildJpeg({ width: 192, height: 108 })));
  assert.deepEqual(
    { width: info.width, height: info.height, orientation: info.orientation, progressive: info.progressive, cmyk: info.cmyk },
    { width: 192, height: 108, orientation: 1, progressive: false, cmyk: false }
  );
});

test('scanJpeg：EXIF orientation=6 被解析', () => {
  const exif = u8(withExifOrientation(buildJpeg({ width: 80, height: 60 }), 6));
  const info = ImageToPdf.scanJpeg(exif);
  assert.equal(info.orientation, 6);
});

test('scanPng：解析尺寸/颜色类型/交错标志', () => {
  const info = ImageToPdf.scanPng(u8(buildPng({ width: 80, height: 60, rgba: solidRgba(80, 60, [1, 2, 3, 255]) })));
  assert.deepEqual(
    { width: info.width, height: info.height, interlaced: info.interlaced },
    { width: 80, height: 60, interlaced: false }
  );
  assert.throws(() => ImageToPdf.scanJpeg(u8(buildPng({ width: 8, height: 8, rgba: solidRgba(8, 8, [0, 0, 0, 255]) }))), /不是有效 JPEG/);
  assert.throws(() => ImageToPdf.scanPng(u8(buildJpeg({ width: 8, height: 8 }))), /不是有效 PNG/);
});

/* ---------- 直嵌判定（签名优先于 MIME） ---------- */

test('JPEG/PNG 原始字节直嵌（不信任 MIME）', async () => {
  const jpg = u8(buildJpeg({ width: 192, height: 108 }));
  const p1 = await ImageToPdf.prepare({ bytes: jpg, mime: 'application/octet-stream' });
  assert.equal(p1.direct, true);
  assert.equal(p1.format, 'jpeg');
  assert.equal(p1.bytes, jpg, '直嵌应返回原始字节引用');
  assert.equal(typeof p1.convertToPng, 'function', '直嵌形态应提供兜底转换');

  const png = u8(buildPng({ width: 80, height: 60, rgba: solidRgba(80, 60, [1, 2, 3, 255]) }));
  const p2 = await ImageToPdf.prepare({ bytes: png, mime: 'image/jpeg' }); // MIME 谎报为 jpeg
  assert.equal(p2.direct, true);
  assert.equal(p2.format, 'png', '签名（png）应优先于 MIME');
  assert.equal(p2.bytes, png);
});

test('EXIF 方向≠1 的 JPEG → 转换烘焙（直接嵌入会显示错误方向）', async () => {
  // orientation=6 的图在 from-image 解码后宽高互换：80×60 → 60×80
  const { deps, state } = makeDeps(60, 80);
  const exif = u8(withExifOrientation(buildJpeg({ width: 80, height: 60 }), 6));
  const p = await ImageToPdf.prepare({ bytes: exif, mime: 'image/jpeg' }, deps);
  assert.equal(p.direct, false);
  assert.equal(p.sourceFormat, 'jpeg');
  assert.equal(p.note, 'exif-orientation');
  const info = ImageToPdf.scanPng(p.bytes);
  assert.deepEqual({ width: info.width, height: info.height }, { width: 60, height: 80 }, '烘焙方向后的有效 PNG');
  assert.equal(state.closed, 1, 'bitmap.close() 必须执行');
});

test('渐进式 JPEG 被识别为需转换', async () => {
  // 手工构造 SOF2 头部（渐进式标记），仅供扫描器识别
  const bytes = new Uint8Array([
    0xff, 0xd8,                    // SOI
    0xff, 0xc2, 0x00, 0x0b, 0x08,  // SOF2, len=11, 精度 8
    0x00, 0x3c, 0x00, 0x50,        // 高 60 宽 80
    0x03, 0x01, 0x11, 0x00,        // 3 分量
    0xff, 0xd9                     // EOI
  ]);
  const info = ImageToPdf.scanJpeg(bytes);
  assert.equal(info.progressive, true);
  assert.deepEqual({ width: info.width, height: info.height }, { width: 80, height: 60 });

  const { deps } = makeDeps(80, 60);
  const p = await ImageToPdf.prepare({ bytes, mime: 'image/jpeg' }, deps);
  assert.equal(p.direct, false);
  assert.equal(p.note, 'progressive-jpeg');
});

test('CMYK JPEG（4 分量）被识别为需转换', async () => {
  const bytes = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,  // SOF0, len=17
    0x00, 0x3c, 0x00, 0x50,        // 60×80
    0x04,                          // 4 分量 = CMYK
    0x01, 0x00, 0x00, 0x02, 0x00, 0x00, 0x03, 0x00, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xd9
  ]);
  const info = ImageToPdf.scanJpeg(bytes);
  assert.equal(info.cmyk, true);
  const { deps } = makeDeps(80, 60);
  const p = await ImageToPdf.prepare({ bytes, mime: 'image/jpeg' }, deps);
  assert.equal(p.direct, false);
  assert.equal(p.note, 'cmyk-jpeg');
});

test('交错 PNG（IHDR interlace≠0）→ 转换', async () => {
  const png = u8(buildPng({ width: 8, height: 8, rgba: solidRgba(8, 8, [1, 2, 3, 255]) }));
  png[28] = 1; // IHDR 交错字节置 1（Adam7）
  const { deps } = makeDeps(8, 8);
  const p = await ImageToPdf.prepare({ bytes: png, mime: 'image/png' }, deps);
  assert.equal(p.direct, false);
  assert.equal(p.note, 'interlaced-png');
  assert.equal(p.sourceFormat, 'png');
});

/* ---------- 转换路径（注入解码/编码） ---------- */

test('GIF → 首帧转 PNG，动图标记为 true，bitmap.close() 执行', async () => {
  const { deps, state } = makeDeps(80, 60);
  const p = await ImageToPdf.prepare({ bytes: u8(buildGif({ width: 80, height: 60 })), mime: 'image/gif' }, deps);
  assert.equal(p.direct, false);
  assert.equal(p.format, 'png');
  assert.equal(p.sourceFormat, 'gif');
  assert.equal(p.animated, true, 'GIF 应标记为动图（首帧策略）');
  assert.deepEqual(ImageToPdf.scanPng(p.bytes), { width: 80, height: 60, colorType: 6, interlaced: false });
  assert.equal(state.closed, 1);
  assert.equal(state.drawCalls, 1);
});

test('BMP → 转 PNG（签名为 bmp，非动图）', async () => {
  const { deps, state } = makeDeps(80, 60);
  const p = await ImageToPdf.prepare({ bytes: u8(buildBmp({ width: 80, height: 60 })), mime: 'image/bmp' }, deps);
  assert.equal(p.direct, false);
  assert.equal(p.sourceFormat, 'bmp');
  assert.equal(p.animated, false);
  assert.equal(ImageToPdf.scanPng(p.bytes).width, 80);
  assert.equal(state.closed, 1);
});

test('未知签名（垃圾字节）与解码器失败 → 报错含来源格式', async () => {
  const failing = {
    decodeBitmap: async () => {
      throw new Error('浏览器不支持该格式');
    },
    encodePng: async () => new Uint8Array(0)
  };
  // 垃圾字节 → unknown，解码器拒收 → 失败
  await assert.rejects(
    () => ImageToPdf.prepare({ bytes: new Uint8Array([1, 2, 3, 4, 5]), mime: '' }, failing),
    /图片转换失败（unknown）/
  );
  // GIF + 解码器拒收 → 失败
  await assert.rejects(
    () => ImageToPdf.prepare({ bytes: u8(buildGif({ width: 8, height: 8 })), mime: 'image/gif' }, failing),
    /图片转换失败（gif）.*浏览器不支持/
  );
});

test('转换失败不得产出字节；空字节/非 Uint8Array 明确报错', async () => {
  await assert.rejects(() => ImageToPdf.prepare({ bytes: new Uint8Array(0), mime: 'image/png' }), /图片字节为空/);
  await assert.rejects(() => ImageToPdf.prepare({ bytes: 'not-bytes', mime: 'image/png' }), /Uint8Array/);
  await assert.rejects(() => ImageToPdf.prepare({}, null), /图片字节必须是 Uint8Array/);
});

/* ---------- 直嵌失败的运行时兜底 ---------- */

test('直嵌形态的 convertToPng() 可作为兜底（EXIF 场景之外的通用转换）', async () => {
  const { deps, state } = makeDeps(192, 108);
  const jpg = u8(buildJpeg({ width: 192, height: 108 }));
  const p = await ImageToPdf.prepare({ bytes: jpg, mime: 'image/jpeg' }, deps);
  assert.equal(p.direct, true);
  const converted = await p.convertToPng();
  assert.equal(converted.format, 'png');
  assert.deepEqual(ImageToPdf.scanPng(converted.bytes), { width: 192, height: 108, colorType: 6, interlaced: false });
  assert.equal(state.closed, 1);
});

/* ---------- SVG 兜底尺寸 ---------- */

test('svgFallbackSize：viewBox 比例长边 1920，缺失时 1920×1080', () => {
  assert.deepEqual(ImageToPdf.svgFallbackSize('<svg viewBox="0 0 960 540"></svg>'), { width: 1920, height: 1080 });
  assert.deepEqual(ImageToPdf.svgFallbackSize('<svg viewBox="0 0 540 960"></svg>'), { width: 1080, height: 1920 });
  assert.deepEqual(ImageToPdf.svgFallbackSize('<svg width="100" height="50"></svg>'), { width: 1920, height: 1080 });
  assert.deepEqual(ImageToPdf.svgFallbackSize(''), { width: 1920, height: 1080 });
});

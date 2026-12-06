/* PDF 装配模块测试：node tests/pdf-doc.test.js
 *
 * 使用实际 vendored pdf-lib（非 mock）驱动 pdf-doc.js：
 * 生成 → save → PDFDocument.load() 重新解析，运行时验证页数、页序、页面尺寸与宽高比。
 * JPEG 夹具由 tests/helpers/jpeg.js（真实熵编码）按需生成；PNG 夹具复用 tests/helpers/png.js。 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WQXTPdfDoc = require('../pdf-doc.js');
const PDFLib = require('../vendor/pdf-lib.min.js');
const { buildJpeg } = require('./helpers/jpeg.js');
const { buildPng, solidRgba } = require('./helpers/png.js');

// PNG 夹具：纯色填充
function pngBytes(width, height) {
  return buildPng({ width, height, rgba: solidRgba(width, height, [200, 60, 20, 255]) });
}

async function buildAndLoad(entries) {
  const builder = await WQXTPdfDoc.createPdfBuilder({ pdfLib: PDFLib });
  for (const entry of entries) await builder.addImage(entry);
  const saved = await builder.save();
  assert.ok(saved instanceof Uint8Array, 'save() 应返回 Uint8Array');
  assert.equal(String.fromCharCode(saved[0], saved[1], saved[2], saved[3]), '%PDF', '应为 PDF 文件头');
  return PDFLib.PDFDocument.load(saved);
}

// 断言一组页面尺寸与预期一致（pt）
function assertPageSizes(pages, expected) {
  assert.equal(pages.length, expected.length, '页数应一致');
  pages.forEach((page, index) => {
    const [w, h] = expected[index];
    assert.ok(Math.abs(page.getWidth() - w) < 0.02, `第 ${index + 1} 页宽度应为 ${w}，实际 ${page.getWidth()}`);
    assert.ok(Math.abs(page.getHeight() - h) < 0.02, `第 ${index + 1} 页高度应为 ${h}，实际 ${page.getHeight()}`);
  });
}

/* ---------- 1/2. 单张 JPEG / PNG 各生成单页 ---------- */

test('单张 JPEG → 单页 PDF，可通过 load() 重新解析', async () => {
  const doc = await buildAndLoad([{ bytes: buildJpeg({ width: 192, height: 108 }), format: 'jpeg' }]);
  assert.equal(doc.getPageCount(), 1);
  assertPageSizes(doc.getPages(), [[960, 540]]);
});

test('单张 PNG → 单页 PDF，可通过 load() 重新解析', async () => {
  const doc = await buildAndLoad([{ bytes: pngBytes(80, 60), format: 'png' }]);
  assert.equal(doc.getPageCount(), 1);
  assertPageSizes(doc.getPages(), [[720, 540]]);
});

/* ---------- 3/4. 页数与页序 ---------- */

test('多张图片 → 页数与添加数量一致', async () => {
  const entries = [
    { bytes: buildJpeg({ width: 192, height: 108 }), format: 'jpeg' },
    { bytes: pngBytes(80, 60), format: 'png' },
    { bytes: buildJpeg({ width: 90, height: 160 }), format: 'jpeg' },
    { bytes: pngBytes(100, 100), format: 'png' }
  ];
  const doc = await buildAndLoad(entries);
  assert.equal(doc.getPageCount(), 4);
});

test('页面顺序与添加顺序一致（每页尺寸互不相同作为顺序指纹）', async () => {
  const entries = [
    { bytes: pngBytes(80, 60), format: 'png' },        // 720×540
    { bytes: buildJpeg({ width: 192, height: 108 }), format: 'jpeg' }, // 960×540
    { bytes: pngBytes(90, 160), format: 'png' },       // 540×960
    { bytes: buildJpeg({ width: 100, height: 100 }), format: 'jpeg' }  // 540×540
  ];
  const doc = await buildAndLoad(entries);
  assertPageSizes(doc.getPages(), [
    [720, 540],
    [960, 540],
    [540, 960],
    [540, 540]
  ]);
});

/* ---------- 5/6/7. 页面尺寸、长边上限与宽高比 ---------- */

test('16:9 / 4:3 / 9:16 页面尺寸符合规格（540 短边目标）', async () => {
  const doc = await buildAndLoad([
    { bytes: buildJpeg({ width: 192, height: 108 }), format: 'jpeg' }, // 16:9
    { bytes: pngBytes(80, 60), format: 'png' },                        // 4:3
    { bytes: buildJpeg({ width: 90, height: 160 }), format: 'jpeg' }   // 9:16（竖版）
  ]);
  assertPageSizes(doc.getPages(), [
    [960, 540],
    [720, 540],
    [540, 960]
  ]);
});

test('超宽/超高图片遵守长边 960pt 上限', async () => {
  const doc = await buildAndLoad([
    { bytes: buildJpeg({ width: 210, height: 90 }), format: 'jpeg' },  // 21:9 超宽
    { bytes: buildJpeg({ width: 90, height: 210 }), format: 'jpeg' }   // 9:21 超高
  ]);
  assertPageSizes(doc.getPages(), [
    [960, 411.43],
    [411.43, 960]
  ]);
});

test('页面宽高比与原图一致（含封顶页）', async () => {
  const doc = await buildAndLoad([
    { bytes: buildJpeg({ width: 192, height: 108 }), format: 'jpeg' },
    { bytes: pngBytes(80, 60), format: 'png' },
    { bytes: buildJpeg({ width: 210, height: 90 }), format: 'jpeg' },
    { bytes: buildJpeg({ width: 63, height: 210 }), format: 'jpeg' }
  ]);
  const pixelDims = [[192, 108], [80, 60], [210, 90], [63, 210]];
  doc.getPages().forEach((page, index) => {
    const [pw, ph] = pixelDims[index];
    const pageRatio = page.getWidth() / page.getHeight();
    const pixelRatio = pw / ph;
    assert.ok(
      Math.abs(pageRatio - pixelRatio) < 1e-3,
      `第 ${index + 1} 页比例 ${pageRatio.toFixed(4)} 应等于像素比例 ${pixelRatio.toFixed(4)}`
    );
  });
});

/* ---------- 8. 空输入与非法格式 ---------- */

test('空字节 / 非 Uint8Array / 非法格式 / 非法尺寸均明确报错', async () => {
  const builder = await WQXTPdfDoc.createPdfBuilder({ pdfLib: PDFLib });
  await assert.rejects(
    () => builder.addImage({ bytes: new Uint8Array(0), format: 'png' }),
    /图片字节为空/
  );
  await assert.rejects(
    () => builder.addImage({ bytes: 'not-bytes', format: 'png' }),
    /Uint8Array/
  );
  await assert.rejects(
    () => builder.addImage({ bytes: pngBytes(8, 8), format: 'gif' }),
    /不支持的图片格式/
  );
  await assert.rejects(
    () => builder.addImage({ bytes: pngBytes(8, 8), format: 'webp' }),
    /不支持的图片格式/
  );
  await assert.rejects(
    () => builder.addImage({ bytes: pngBytes(8, 8) }),
    /不支持的图片格式/
  );
  await assert.rejects(
    () => builder.addImage({ bytes: pngBytes(8, 8), format: 'JPEG 大写' }),
    /不支持的图片格式/
  );
  assert.equal(builder.pageCount, 0, '失败调用不得产生页面');
});

test('pageSizeForPixels 纯函数：标准比例、封顶与非法尺寸', () => {
  assert.deepEqual(WQXTPdfDoc.pageSizeForPixels(1920, 1080), { width: 960, height: 540 });
  assert.deepEqual(WQXTPdfDoc.pageSizeForPixels(4000, 3000), { width: 720, height: 540 });
  assert.deepEqual(WQXTPdfDoc.pageSizeForPixels(1080, 1920), { width: 540, height: 960 });
  assert.deepEqual(WQXTPdfDoc.pageSizeForPixels(1, 1), { width: 540, height: 540 });
  assert.deepEqual(WQXTPdfDoc.pageSizeForPixels(500, 500), { width: 540, height: 540 });
  assert.deepEqual(WQXTPdfDoc.pageSizeForPixels(2100, 900), { width: 960, height: 411.43 });
  assert.deepEqual(WQXTPdfDoc.pageSizeForPixels(900, 2100), { width: 411.43, height: 960 });
  for (const [w, h] of [[0, 100], [-5, 100], [100, 0], [NaN, 100], [Infinity, 100], ['x', 100]]) {
    assert.throws(() => WQXTPdfDoc.pageSizeForPixels(w, h), /非法图片尺寸/, `${w}×${h} 应被拒绝`);
  }
});

/* ---------- 9. 嵌入失败不留空白页 ---------- */

test('嵌入失败（垃圾字节 / 格式与内容不符）→ 报错且不产生页面，后续仍可用', async () => {
  const builder = await WQXTPdfDoc.createPdfBuilder({ pdfLib: PDFLib });
  await assert.rejects(
    () => builder.addImage({ bytes: new Uint8Array([1, 2, 3, 4, 5]), format: 'jpeg' }),
    /图片嵌入失败（jpeg）/
  );
  assert.equal(builder.pageCount, 0, '嵌入失败不得留下空白页');

  // 内容是 JPEG 但声明为 png → embedPng 失败
  await assert.rejects(
    () => builder.addImage({ bytes: buildJpeg({ width: 80, height: 60 }), format: 'png' }),
    /图片嵌入失败（png）/
  );
  assert.equal(builder.pageCount, 0, '失败调用不得累积页面');

  // 失败之后文档仍可继续正常装配
  await builder.addImage({ bytes: pngBytes(80, 60), format: 'png' });
  assert.equal(builder.pageCount, 1, '失败后成功添加应恰好 1 页');
  const doc = await PDFLib.PDFDocument.load(await builder.save());
  assert.equal(doc.getPageCount(), 1, '最终 PDF 不得包含空白页');
});

/* ---------- 10. 空文档禁止保存 ---------- */

test('没有任何页面时 save() 报错', async () => {
  const builder = await WQXTPdfDoc.createPdfBuilder({ pdfLib: PDFLib });
  await assert.rejects(() => builder.save(), /没有任何页面，禁止生成空 PDF/);
});

/* ---------- 11. pdf-lib 注入路径 ---------- */

test('未提供 pdf-lib 时明确报错；globalThis.PDFLib 注入路径可用', async () => {
  await assert.rejects(() => WQXTPdfDoc.createPdfBuilder(), /pdf-lib 不可用/);

  const previous = globalThis.PDFLib;
  globalThis.PDFLib = PDFLib;
  try {
    const builder = await WQXTPdfDoc.createPdfBuilder(); // 不传 options，走全局注入
    await builder.addImage({ bytes: buildJpeg({ width: 192, height: 108 }), format: 'jpeg' });
    const doc = await PDFLib.PDFDocument.load(await builder.save());
    assert.equal(doc.getPageCount(), 1);
  } finally {
    if (previous === undefined) delete globalThis.PDFLib;
    else globalThis.PDFLib = previous;
  }
});

test('非精确包装视图（Node 池化 Buffer）输入同样可用', async () => {
  // helpers 返回 Buffer（byteOffset≠0 的池化视图），pdf-lib 直接解析会越界；
  // addImage 内部统一精确化后必须正常工作
  const builder = await WQXTPdfDoc.createPdfBuilder({ pdfLib: PDFLib });
  const pooled = buildJpeg({ width: 192, height: 108 }); // Buffer
  assert.equal(pooled instanceof Uint8Array, true);
  await builder.addImage({ bytes: pooled, format: 'jpeg' });
  const doc = await PDFLib.PDFDocument.load(await builder.save());
  assert.equal(doc.getPageCount(), 1);
  assertPageSizes(doc.getPages(), [[960, 540]]);
});

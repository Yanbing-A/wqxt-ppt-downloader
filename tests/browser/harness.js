/* 浏览器端验证：使用 dedupe.js 的真实默认实现（crypto.subtle + createImageBitmap +
 * OffscreenCanvas），在真实 Chromium/Edge 环境中对合成夹具执行去重路径。
 * 全部夹具为程序合成，不访问任何真实课程内容。 */
'use strict';

(async () => {
  const results = [];
  const log = (status, name) => {
    const line = `WQXT-BROWSER-TEST ${status} ${name}`;
    results.push(line);
    document.getElementById('results').textContent = results.join('\n');
  };
  const ok = (cond, name) => log(cond ? 'PASS' : 'FAIL', name);

  const fetchBytes = async (path) => new Uint8Array(await (await fetch(path)).arrayBuffer());

  // 用 node:crypto 之外的独立途径核对本机 Web Crypto（FIPS 向量）
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const digestHex = async (bytes) => hex(await crypto.subtle.digest('SHA-256', bytes));

  /* ---- 0. 环境自检 ---- */
  ok(window.isSecureContext === true, '环境: HTTPS/安全上下文 (isSecureContext)');
  ok(Boolean(crypto?.subtle?.digest), '环境: crypto.subtle 可用');

  /* ---- 1. 原生 SHA-256（Web Crypto） ---- */
  const abcVector = await digestHex(new TextEncoder().encode('abc'));
  ok(abcVector === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    'WebCrypto: crypto.subtle.digest SHA-256 标准向量 (abc)');
  const moduleVector = await WQXTDedupe.sha256OfParts([new TextEncoder().encode('abc')]);
  ok(moduleVector === abcVector, 'WebCrypto: dedupe.sha256OfParts 与原生 digest 一致');

  /* ---- 2. 动图检测（真实字节） ---- */
  const staticPng = await fetchBytes('/fixtures/static-rgba.png');
  const apng = await fetchBytes('/fixtures/apng.png');
  ok(WQXTDedupe.looksAnimated(staticPng, 'image/png') === false, '检测: 静态 PNG → 非动图');
  ok(WQXTDedupe.looksAnimated(apng, 'image/png') === true, '检测: APNG → 动图');
  ok(WQXTDedupe.looksAnimated(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg') === false, '检测: JPEG → 非动图');

  /* ---- 3. 字节级去重（同夹具取两次，字节必然相同） ---- */
  {
    const d = WQXTDedupe.createSlideDeduper();
    const v1 = await d.consider({ bytes: staticPng, mime: 'image/png' });
    const v2 = await d.consider({ bytes: staticPng, mime: 'image/png' });
    ok(v1.keep === true && v2.keep === false && v2.reason === 'byte-identical',
      '去重: 字节相同 → 排除');
  }

  /* ---- 4. 像素级去重：真实 createImageBitmap/OffscreenCanvas 解码路径 ---- */
  {
    const rgbVariant = await fetchBytes('/fixtures/static-rgb.png');
    const sameBytes = staticPng.length !== rgbVariant.length
      || !staticPng.every((b, i) => b === rgbVariant[i]);
    const d = WQXTDedupe.createSlideDeduper();
    const v1 = await d.consider({ bytes: staticPng, mime: 'image/png' });
    const v2 = await d.consider({ bytes: rgbVariant, mime: 'image/png' });
    ok(sameBytes && v1.keep && !v2.keep && v2.reason === 'pixel-identical',
      '去重: 不同编码同像素（真实浏览器解码）→ 像素级排除');
  }

  /* ---- 5. 仅 1 个像素不同 → 保留 ---- */
  {
    const oneOff = await fetchBytes('/fixtures/one-pixel-off.png');
    const d = WQXTDedupe.createSlideDeduper();
    await d.consider({ bytes: staticPng, mime: 'image/png' });
    const v = await d.consider({ bytes: oneOff, mime: 'image/png' });
    ok(v.keep === true, '去重: 单像素不同 → 保留');
  }

  /* ---- 6. 半透明像素 → 保守跳过像素比对 ---- */
  {
    const a = await fetchBytes('/fixtures/translucent-a.png');
    const b = await fetchBytes('/fixtures/translucent-b.png');
    const d = WQXTDedupe.createSlideDeduper();
    const v1 = await d.consider({ bytes: a, mime: 'image/png' });
    const v2 = await d.consider({ bytes: b, mime: 'image/png' });
    ok(v1.keep && v2.keep && v2.reason !== 'pixel-identical',
      '去重: 半透明像素保守保留（不像素级合并）');
  }

  /* ---- 7. APNG 保护：首帧相同也不与静态图合并；相同 APNG 字节 → 排除 ---- */
  {
    const d = WQXTDedupe.createSlideDeduper();
    const v1 = await d.consider({ bytes: apng, mime: 'image/png' });
    const vStatic = await d.consider({ bytes: staticPng, mime: 'image/png' });
    ok(v1.keep && v1.reason === 'unique-byte-only' && vStatic.keep,
      '去重: APNG 不做像素比对（不与首帧相同的静态图合并）');
    const v2 = await d.consider({ bytes: apng, mime: 'image/png' });
    ok(!v2.keep && v2.reason === 'byte-identical', '去重: 字节相同的 APNG → 排除');
  }

  /* ---- 8. 损坏图片 → 保留 ---- */
  {
    const junk = await fetchBytes('/fixtures/malformed.png');
    const d = WQXTDedupe.createSlideDeduper();
    const v = await d.consider({ bytes: junk, mime: 'image/png' });
    ok(v.keep === true, '兜底: 解码失败 → 保留');
  }

  /* ---- 9. EXIF 方向：canvas JPEG 注入 APP1(orientation=6) → 解码尺寸应旋转 ---- */
  try {
    // 40×20 横幅画布 → JPEG
    const canvas = document.createElement('canvas');
    canvas.width = 40; canvas.height = 20;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, 40, 20);
    grad.addColorStop(0, '#ff0000'); grad.addColorStop(1, '#0000ff');
    ctx.fillStyle = grad; ctx.fillRect(0, 0, 40, 20);
    const jpeg = new Uint8Array(await (await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9))).arrayBuffer());

    // 解析 SOF 原始尺寸（不依赖 imageOrientation 行为）
    function sofDims(b) {
      for (let i = 2; i + 9 < b.length;) {
        if (b[i] !== 0xff) { i += 1; continue; }
        const marker = b[i + 1];
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
        }
        const len = (b[i + 2] << 8) | b[i + 3];
        i += 2 + len;
      }
      return null;
    }

    // 注入 EXIF APP1（orientation=6：显示时旋转 90°）
    const tiff = new Uint8Array(26);
    const dv = new DataView(tiff.buffer);
    tiff.set([0x4d, 0x4d, 0x00, 0x2a], 0); // 'MM', 0x002A
    dv.setUint32(4, 8);
    dv.setUint16(8, 1);        // IFD0 条目数
    dv.setUint16(10, 0x0112);  // Orientation
    dv.setUint16(12, 3);       // SHORT
    dv.setUint32(14, 1);       // count
    dv.setUint16(18, 6);       // 值：6 = 旋转 90°
    const payload = new Uint8Array(32);
    payload.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 0); // 'Exif\0\0'
    payload.set(tiff, 6);
    const exif = new Uint8Array(4 + 32);
    exif.set([0xff, 0xe1], 0);
    exif[2] = (34 >> 8) & 0xff; exif[3] = 34 & 0xff;
    payload && exif.set(payload, 4);
    const oriented = new Uint8Array(jpeg.length + exif.length);
    oriented.set(jpeg.subarray(0, 2), 0);
    oriented.set(exif, 2);
    oriented.set(jpeg.subarray(2), 2 + exif.length);

    const raw = sofDims(jpeg);
    const bitmap = await createImageBitmap(new Blob([oriented], { type: 'image/jpeg' }), { imageOrientation: 'from-image' });
    const swapped = bitmap.width === raw.h && bitmap.height === raw.w;
    const dimsText = `SOF=${raw.w}x${raw.h} → 解码=${bitmap.width}x${bitmap.height}`;
    bitmap.close();
    ok(swapped, `EXIF: orientation=6 应旋转解码尺寸（${dimsText}）`);
    if (!swapped) log('NOTE', `EXIF 解码尺寸未旋转：${dimsText}（浏览器对该合成 EXIF 未生效，需人工复核）`);
  } catch (error) {
    log('FAIL', `EXIF: 测试执行异常 ${String(error && error.message || error)}`);
  }

  /* ---- 10. 会话隔离 ---- */
  {
    const d1 = WQXTDedupe.createSlideDeduper();
    const d2 = WQXTDedupe.createSlideDeduper();
    await d1.consider({ bytes: staticPng, mime: 'image/png' });
    const v = await d2.consider({ bytes: staticPng, mime: 'image/png' });
    ok(v.keep === true, '会话: 独立去重器不共享状态');
  }

  /* ---- 11+. PDF 导出（PDF-2）：真实 pdf-lib + 真实解码/画布转换 ---- */

  ok(Boolean(window.PDFLib?.PDFDocument), 'PDF: vendored pdf-lib 已加载');
  ok(Boolean(window.WQXTImageToPdf && window.WQXTPdfDoc), 'PDF: pdf-image / pdf-doc 模块已加载');

  const ImageToPdf = window.WQXTImageToPdf;
  const PdfDoc = window.WQXTPdfDoc;
  const PDFLibRef = window.PDFLib;

  // canvas 真实编码夹具
  const canvasBytes = async (w, h, type, quality) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, '#ff8800'); grad.addColorStop(1, '#0044ff');
    ctx.fillStyle = grad; ctx.fillRect(0, 0, w, h);
    const blob = await new Promise((r) => c.toBlob(r, type, quality));
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  };

  const builder = await PdfDoc.createPdfBuilder(); // 默认走全局 PDFLib
  const expectedPages = [];   // [页面pt宽, 页面pt高, 像素宽, 像素高, 说明]

  // JPEG 16:9 / PNG 4:3 直嵌（canvas 真实编码字节）
  const jpeg169 = await canvasBytes(192, 108, 'image/jpeg', 0.9);
  const png43 = await canvasBytes(80, 60, 'image/png');
  ok(Boolean(jpeg169 && png43), 'PDF: canvas 编码 JPEG/PNG 夹具');
  {
    const p = await ImageToPdf.prepare({ bytes: jpeg169, mime: 'image/jpeg' });
    ok(p.direct === true && p.format === 'jpeg' && p.sourceFormat === 'jpeg',
      `图片: JPEG 签名直嵌（note=${p.note || '无'}）`);
    await builder.addImage({ bytes: p.bytes, format: p.format });
    expectedPages.push([960, 540, 192, 108, 'jpeg16:9']);
  }
  {
    const p = await ImageToPdf.prepare({ bytes: png43, mime: 'image/png' });
    ok(p.direct === true && p.format === 'png' && p.sourceFormat === 'png', '图片: PNG 签名直嵌');
    await builder.addImage({ bytes: p.bytes, format: p.format });
    expectedPages.push([720, 540, 80, 60, 'png4:3']);
  }

  // WebP → 转换 PNG（浏览器支持编码时执行；不支持则明确标记未执行）
  const webp916 = await canvasBytes(90, 160, 'image/webp');
  if (webp916) {
    const p = await ImageToPdf.prepare({ bytes: webp916, mime: 'image/webp' });
    ok(p.direct === false && p.sourceFormat === 'webp' && p.format === 'png', '图片: WebP → 转换 PNG');
    await builder.addImage({ bytes: p.bytes, format: p.format });
    expectedPages.push([540, 960, 90, 160, 'webp9:16']);
  } else {
    log('NOTE', '图片: 该浏览器不支持 canvas WebP 编码 → 该项未执行（不计通过）');
  }

  // GIF（真实解码：首帧）与 BMP（真实解码）→ 转换 PNG
  {
    const gifBytes = await fetchBytes('/fixtures/static.gif');
    let gifPrepared = null;
    let gifError = '';
    try {
      gifPrepared = await ImageToPdf.prepare({ bytes: gifBytes, mime: 'image/gif' });
    } catch (e) {
      gifError = e.message;
    }
    if (gifPrepared) {
      ok(gifPrepared.direct === false && gifPrepared.sourceFormat === 'gif' && gifPrepared.animated === true, '图片: GIF 识别动图 → 首帧转 PNG');
      await builder.addImage({ bytes: gifPrepared.bytes, format: gifPrepared.format });
      expectedPages.push([540, 540, 96, 96, 'gif1:1']);
    } else {
      ok(false, `图片: GIF 转换失败: ${gifError}`);
    }
  }
  {
    const p = await ImageToPdf.prepare({ bytes: await fetchBytes('/fixtures/static.bmp'), mime: 'image/bmp' });
    ok(p.direct === false && p.sourceFormat === 'bmp' && p.format === 'png', '图片: BMP → 转换 PNG');
    await builder.addImage({ bytes: p.bytes, format: p.format });
    expectedPages.push([720, 540, 80, 60, 'bmp4:3']);
  }

  // SVG → data URL 光栅化（自包含，无外部资源）
  {
    const svgBytes = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"><rect width="960" height="540" fill="#204080"/><circle cx="480" cy="270" r="100" fill="#ffaa00"/></svg>'
    );
    const p = await ImageToPdf.prepare({ bytes: svgBytes, mime: 'image/svg+xml' });
    ok(p.direct === false && p.sourceFormat === 'svg' && p.format === 'png', '图片: SVG → 光栅化 PNG');
    await builder.addImage({ bytes: p.bytes, format: p.format });
    expectedPages.push([960, 540, 960, 540, 'svg16:9']);
  }

  // 保存 → 重新解析：页数、顺序、尺寸、宽高比
  {
    const saved = await builder.save();
    ok(saved instanceof Uint8Array && saved[0] === 0x25, 'PDF: save() 返回 %PDF 字节流');
    const doc = await PDFLibRef.PDFDocument.load(saved);
    const pages = doc.getPages();
    ok(pages.length === expectedPages.length, `PDF: 页数 ${pages.length}/${expectedPages.length}（含混合格式）`);
    let sizeOk = true;
    let ratioOk = true;
    pages.forEach((page, i) => {
      const [ptW, ptH, pxW, pxH] = expectedPages[i];
      if (Math.abs(page.getWidth() - ptW) > 0.02 || Math.abs(page.getHeight() - ptH) > 0.02) sizeOk = false;
      const ratioPage = page.getWidth() / page.getHeight();
      const ratioPixel = pxW / pxH;
      if (Math.abs(ratioPage - ratioPixel) > 1e-3) ratioOk = false;
    });
    ok(sizeOk, 'PDF: 每页尺寸符合短边 540/长边 960 规格');
    ok(ratioOk, 'PDF: 每页宽高比与原图一致');
    ok(pages[0].getWidth() === 960 && pages[1].getWidth() === 720, 'PDF: 页序与添加顺序一致（16:9 在前、4:3 在后）');
  }

  // 失败处理：损坏图片 → 失败路径，不产生空白页
  {
    const b2 = await PdfDoc.createPdfBuilder();
    const good = await ImageToPdf.prepare({ bytes: png43, mime: 'image/png' });
    await b2.addImage({ bytes: good.bytes, format: good.format });
    const broken = png43.slice(0, 40); // 头部合法、数据截断：prepare 判直嵌，真实嵌入失败 → 兜底转换亦失败
    let failedAsExpected = false;
    try {
      const p = await ImageToPdf.prepare({ bytes: broken, mime: 'image/png' });
      try {
        await b2.addImage({ bytes: p.bytes, format: p.format });
      } catch {
        if (p.direct) {
          try {
            const converted = await p.convertToPng();
            await b2.addImage({ bytes: converted.bytes, format: converted.format });
          } catch {
            failedAsExpected = true; // 直嵌与兜底均失败 → 计失败页
          }
        } else {
          failedAsExpected = true;
        }
      }
    } catch {
      failedAsExpected = true;
    }
    ok(failedAsExpected, 'PDF: 损坏图片按失败页处理（直嵌+兜底均拒绝）');
    const d2 = await PDFLibRef.PDFDocument.load(await b2.save());
    ok(d2.getPageCount() === 1, 'PDF: 失败页不产生空白页（文档仍 1 页）');
  }

  // AVIF：Chromium 无法以 canvas 合成有效 AVIF 字节流 → 浏览器端真实解码项标记为未执行
  log('NOTE', 'AVIF: 本环境无法合成有效 AVIF 样本 → 浏览器解码项未执行（签名/bmff 分支由 Node 单测覆盖）');

  log('DONE', `共 ${results.filter((r) => r.includes('PASS')).length} 项通过`);
  document.getElementById('results').textContent = results.join('\n');
  document.title = 'HARNESS-FINISHED';
})().catch((error) => {
  document.getElementById('results').textContent =
    `WQXT-BROWSER-TEST FAIL harness 崩溃: ${String(error && error.stack || error)}`;
  document.title = 'HARNESS-CRASHED';
});

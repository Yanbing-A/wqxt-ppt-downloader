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

  log('DONE', `共 ${results.filter((r) => r.includes('PASS')).length} 项通过`);
  document.getElementById('results').textContent = results.join('\n');
  document.title = 'HARNESS-FINISHED';
})().catch((error) => {
  document.getElementById('results').textContent =
    `WQXT-BROWSER-TEST FAIL harness 崩溃: ${String(error && error.stack || error)}`;
  document.title = 'HARNESS-CRASHED';
});

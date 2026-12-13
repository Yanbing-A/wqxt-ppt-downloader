/* 问渠学堂 PPT 下载器 — PPTX（OOXML）生成器
 *
 * 把「一页一张图」的幻灯片图片打包成真正的 .pptx：
 *   - 每张图片独占一页，按 16:9 画布等比缩放并居中（不拉伸、不裁切）；
 *   - 页面底色为白色，图片比例不是 16:9 时四周留白；
 *   - 输出的是「零件表」，由调用方用现成的 ZIP 生成器封包。
 *
 * 不依赖任何第三方库：浏览器里挂在 globalThis.WQXT_PPTX，
 * Node 里可以直接 require 用于测试。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.WQXT_PPTX = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
  const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  const NS_PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const NS_CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

  const REL_TYPE = {
    officeDocument: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
    slideMaster: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster',
    slideLayout: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout',
    slide: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
    theme: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme',
    image: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image'
  };

  const CONTENT_TYPE = {
    png: 'image/png',
    jpg: 'image/jpeg',
    gif: 'image/gif',
    bmp: 'image/bmp'
  };

  const SLIDE_CT = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml';

  // 16:9 宽屏，13.333in × 7.5in
  const SLIDE_W = 12192000;
  const SLIDE_H = 6858000;

  const encoder = new TextEncoder();
  const enc = (text) => encoder.encode(text);

  function xmlEscape(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* 统一扩展名：jpeg → jpg，无法识别的一律当 png */
  function normalizeExt(value) {
    const ext = String(value || '').replace(/^\./, '').toLowerCase();
    if (ext === 'jpeg') return 'jpg';
    if (ext === 'jpg' || ext === 'png' || ext === 'gif' || ext === 'bmp') return ext;
    return 'png';
  }

  function slidePictureBox(width, height) {
    // 只用来比较宽高比，传像素或 EMU 都可以
    const w = Number(width) > 0 ? Number(width) : 0;
    const h = Number(height) > 0 ? Number(height) : 0;
    if (!w || !h) {
      return { x: 0, y: 0, cx: SLIDE_W, cy: SLIDE_H };
    }
    const scale = Math.min(SLIDE_W / w, SLIDE_H / h);
    const cx = Math.max(1, Math.round(w * scale));
    const cy = Math.max(1, Math.round(h * scale));
    return {
      x: Math.round((SLIDE_W - cx) / 2),
      y: Math.round((SLIDE_H - cy) / 2),
      cx,
      cy
    };
  }

  function contentTypesXml(images) {
    const mediaExts = Array.from(new Set(images.map((img) => normalizeExt(img.ext)))).sort();
    const defaults = [
      `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
      `<Default Extension="xml" ContentType="application/xml"/>`
    ].concat(mediaExts.map((ext) => `<Default Extension="${ext}" ContentType="${CONTENT_TYPE[ext]}"/>`));

    const overrides = [
      ['/ppt/presentation.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'],
      ['/ppt/slideMasters/slideMaster1.xml', 'application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml'],
      ['/ppt/slideLayouts/slideLayout1.xml', 'application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml'],
      ['/ppt/theme/theme1.xml', 'application/vnd.openxmlformats-officedocument.theme+xml']
    ].concat(images.map((_, index) => [`/ppt/slides/slide${index + 1}.xml`, SLIDE_CT]));

    return `${XML_HEAD}<Types xmlns="${NS_CT}">`
      + defaults.map((line) => `\n  ${line}`).join('')
      + overrides.map(([part, type]) => `\n  <Override PartName="${part}" ContentType="${type}"/>`).join('')
      + '\n</Types>\n';
  }

  function rootRelsXml() {
    return `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">`
      + `<Relationship Id="rId1" Type="${REL_TYPE.officeDocument}" Target="ppt/presentation.xml"/>`
      + '</Relationships>\n';
  }

  function presentationXml(count) {
    const ids = [];
    for (let index = 0; index < count; index += 1) {
      ids.push(`<p:sldId id="${256 + index}" r:id="rId${index + 2}"/>`);
    }
    return `${XML_HEAD}<p:presentation xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" saveSubsetFonts="1">`
      + '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>'
      + `<p:sldIdLst>${ids.join('')}</p:sldIdLst>`
      + `<p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}"/>`
      + '<p:notesSz cx="6858000" cy="9144000"/>'
      + '</p:presentation>\n';
  }

  function presentationRelsXml(count) {
    const rels = [`<Relationship Id="rId1" Type="${REL_TYPE.slideMaster}" Target="slideMasters/slideMaster1.xml"/>`];
    for (let index = 0; index < count; index += 1) {
      rels.push(`<Relationship Id="rId${index + 2}" Type="${REL_TYPE.slide}" Target="slides/slide${index + 1}.xml"/>`);
    }
    return `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">${rels.join('')}</Relationships>\n`;
  }

  function emptySpTree() {
    return '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
      + '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>'
      + '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree>';
  }

  function slideMasterXml() {
    return `${XML_HEAD}<p:sldMaster xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">`
      + `<p:cSld>${emptySpTree()}</p:cSld>`
      + '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2"'
      + ' accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
      + '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>'
      + '</p:sldMaster>\n';
  }

  function slideMasterRelsXml() {
    return `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">`
      + `<Relationship Id="rId1" Type="${REL_TYPE.slideLayout}" Target="../slideLayouts/slideLayout1.xml"/>`
      + `<Relationship Id="rId2" Type="${REL_TYPE.theme}" Target="../theme/theme1.xml"/>`
      + '</Relationships>\n';
  }

  function slideLayoutXml() {
    return `${XML_HEAD}<p:sldLayout xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" type="blank" preserve="1">`
      + `<p:cSld name="Blank">${emptySpTree()}</p:cSld>`
      + '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>'
      + '</p:sldLayout>\n';
  }

  function slideLayoutRelsXml() {
    return `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">`
      + `<Relationship Id="rId1" Type="${REL_TYPE.slideMaster}" Target="../slideMasters/slideMaster1.xml"/>`
      + '</Relationships>\n';
  }

  function themeXml() {
    const clr = '<a:clrScheme name="Office">'
      + '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>'
      + '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>'
      + '<a:dk2><a:srgbClr val="44546A"/></a:dk2>'
      + '<a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>'
      + '<a:accent1><a:srgbClr val="4472C4"/></a:accent1>'
      + '<a:accent2><a:srgbClr val="ED7D31"/></a:accent2>'
      + '<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3>'
      + '<a:accent4><a:srgbClr val="FFC000"/></a:accent4>'
      + '<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5>'
      + '<a:accent6><a:srgbClr val="70AD47"/></a:accent6>'
      + '<a:hlink><a:srgbClr val="0563C1"/></a:hlink>'
      + '<a:folHlink><a:srgbClr val="954F72"/></a:folHlink>'
      + '</a:clrScheme>';

    const font = '<a:fontScheme name="Office">'
      + '<a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>'
      + '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>'
      + '</a:fontScheme>';

    const solid = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
    const line = (width) => `<a:ln w="${width}" cap="flat" cmpd="sng" algn="ctr">${solid}<a:prstDash val="solid"/></a:ln>`;
    const fmt = '<a:fmtScheme name="Office">'
      + `<a:fillStyleLst>${solid}${solid}${solid}</a:fillStyleLst>`
      + `<a:lnStyleLst>${line(6350)}${line(12700)}${line(19050)}</a:lnStyleLst>`
      + '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle>'
      + '<a:effectStyle><a:effectLst/></a:effectStyle>'
      + '<a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>'
      + `<a:bgFillStyleLst>${solid}${solid}${solid}</a:bgFillStyleLst>`
      + '</a:fmtScheme>';

    return `${XML_HEAD}<a:theme xmlns:a="${NS_A}" name="Office">`
      + `<a:themeElements>${clr}${font}${fmt}</a:themeElements>`
      + '<a:objectDefaults/><a:extraClrSchemeLst/>'
      + '</a:theme>\n';
  }

  function slideXml(index, image) {
    const name = xmlEscape(`Slide ${index + 1}`);
    const box = slidePictureBox(image.width, image.height);
    return `${XML_HEAD}<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">`
      + '<p:cSld>'
      + '<p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>'
      + '<p:spTree>'
      + '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
      + '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>'
      + '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
      + '<p:pic>'
      + `<p:nvPicPr><p:cNvPr id="2" name="${name}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>`
      + '<p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>'
      + `<p:spPr><a:xfrm><a:off x="${box.x}" y="${box.y}"/><a:ext cx="${box.cx}" cy="${box.cy}"/></a:xfrm>`
      + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
      + '</p:pic>'
      + '</p:spTree>'
      + '</p:cSld>'
      + '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>'
      + '</p:sld>\n';
  }

  function slideRelsXml(index, image) {
    const ext = normalizeExt(image.ext);
    return `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">`
      + `<Relationship Id="rId1" Type="${REL_TYPE.slideLayout}" Target="../slideLayouts/slideLayout1.xml"/>`
      + `<Relationship Id="rId2" Type="${REL_TYPE.image}" Target="../media/image${index + 1}.${ext}"/>`
      + '</Relationships>\n';
  }

  /* 把图片列表编成 OOXML 包里的全部零件。
   * images: [{ data: Uint8Array, ext: 'png'|'jpg'|'gif'|'bmp', width, height }]
   * 返回:   [{ name, data: Uint8Array }] —— 交给 ZIP 生成器即可得到 .pptx */
  function buildParts(images) {
    if (!Array.isArray(images) || !images.length) {
      throw new Error('至少需要一张图片');
    }

    const parts = [];
    const push = (name, text) => parts.push({ name, data: enc(text) });

    push('[Content_Types].xml', contentTypesXml(images));
    push('_rels/.rels', rootRelsXml());
    push('ppt/presentation.xml', presentationXml(images.length));
    push('ppt/_rels/presentation.xml.rels', presentationRelsXml(images.length));
    push('ppt/slideMasters/slideMaster1.xml', slideMasterXml());
    push('ppt/slideMasters/_rels/slideMaster1.xml.rels', slideMasterRelsXml());
    push('ppt/slideLayouts/slideLayout1.xml', slideLayoutXml());
    push('ppt/slideLayouts/_rels/slideLayout1.xml.rels', slideLayoutRelsXml());
    push('ppt/theme/theme1.xml', themeXml());

    images.forEach((image, index) => {
      push(`ppt/slides/slide${index + 1}.xml`, slideXml(index, image));
      push(`ppt/slides/_rels/slide${index + 1}.xml.rels`, slideRelsXml(index, image));
    });

    images.forEach((image, index) => {
      const data = image.data;
      if (!data || !data.length) throw new Error(`第 ${index + 1} 张图片为空`);
      parts.push({
        name: `ppt/media/image${index + 1}.${normalizeExt(image.ext)}`,
        data: data instanceof Uint8Array ? data : new Uint8Array(data)
      });
    });

    return parts;
  }

  return { buildParts, slidePictureBox, SLIDE_W, SLIDE_H };
});

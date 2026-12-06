/* 问渠学堂 PPT 下载器 — PDF 文档装配（纯模块，无 DOM/chrome/网络/图片解码依赖）
 *
 * createPdfBuilder({ pdfLib? })：
 *   pdfLib 缺省取全局 PDFLib（vendor/pdf-lib.min.js，PDF-2 接入 manifest 后可用），
 *   测试可注入（options.pdfLib），Node 下也可直接 require vendor 构建注入。
 *
 * builder.addImage({ bytes, format })：
 *   只接受已规范化的 jpeg / png 字节；其他格式一律报错，由上游转换流程处理。
 *   先嵌入后加页：嵌入失败不会留下空白页面。
 *   每张图片独占一页，铺满页面（不留边距、不拉伸、不裁切）。
 *
 * builder.save()：返回 Uint8Array；没有任何页面时禁止生成空 PDF。
 *
 * 页面尺寸策略（pt）：短边 540、长边上限 960，保持原图宽高比；
 *   16:9 → 960×540，4:3 → 720×540，9:16 → 540×960，超宽/超高按长边 960 封顶。
 *
 * 同时供浏览器（全局 WQXTPdfDoc）与 Node 测试（module.exports）使用。
 */
(() => {
  'use strict';

  const SHORT_SIDE_PT = 540;
  const LONG_SIDE_PT = 960;
  const SUPPORTED_FORMATS = ['jpeg', 'png'];

  function round2(value) {
    return Math.round(value * 100) / 100;
  }

  // 图片像素尺寸 → PDF 页面尺寸（pt）。宽度/高度同源换算，比例保持一致。
  function pageSizeForPixels(width, height) {
    const w = Number(width);
    const h = Number(height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      throw new Error(`非法图片尺寸: ${width}×${height}`);
    }
    let pageW;
    let pageH;
    if (w >= h) {
      pageH = SHORT_SIDE_PT;
      pageW = (w / h) * SHORT_SIDE_PT;
      if (pageW > LONG_SIDE_PT) {
        pageW = LONG_SIDE_PT;
        pageH = (h / w) * LONG_SIDE_PT;
      }
    } else {
      pageW = SHORT_SIDE_PT;
      pageH = (h / w) * SHORT_SIDE_PT;
      if (pageH > LONG_SIDE_PT) {
        pageH = LONG_SIDE_PT;
        pageW = (w / h) * LONG_SIDE_PT;
      }
    }
    return { width: round2(pageW), height: round2(pageH) };
  }

  function assertImageBytes(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new Error('图片字节必须是 Uint8Array');
    if (!bytes.length) throw new Error('图片字节为空');
  }

  async function createPdfBuilder(options = {}) {
    const PDFLib = options.pdfLib || globalThis.PDFLib;
    if (!PDFLib || typeof PDFLib.PDFDocument?.create !== 'function') {
      throw new Error('pdf-lib 不可用（需注入 options.pdfLib，或先加载全局 PDFLib）');
    }
    const doc = await PDFLib.PDFDocument.create();
    let pages = 0;

    return {
      get pageCount() {
        return pages;
      },

      async addImage({ bytes, format } = {}) {
        assertImageBytes(bytes);
        // pdf-lib 解析图片时用 new DataView(bytes.buffer)（忽略视图偏移），
        // 非精确包装的视图（如 Node 池化 Buffer）会越界 → 统一转为精确独立字节
        if (bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength) {
          bytes = Uint8Array.from(bytes);
        }
        const kind = String(format || '').toLowerCase();
        if (!SUPPORTED_FORMATS.includes(kind)) {
          throw new Error(`不支持的图片格式: ${format || '(空)'}（仅接受 ${SUPPORTED_FORMATS.join(' / ')}，其他格式需上游先转换）`);
        }

        // 先嵌入后加页：嵌入失败时不产生任何页面
        let image;
        try {
          image = kind === 'jpeg' ? await doc.embedJpg(bytes) : await doc.embedPng(bytes);
        } catch (error) {
          throw new Error(`图片嵌入失败（${kind}）: ${String(error?.message || error)}`);
        }

        const { width, height } = pageSizeForPixels(image.width, image.height);
        const page = doc.addPage([width, height]);
        page.drawImage(image, { x: 0, y: 0, width, height });
        pages += 1;
        return { width, height };
      },

      async save() {
        if (!pages) throw new Error('没有任何页面，禁止生成空 PDF');
        const saved = await doc.save();
        return saved instanceof Uint8Array ? saved : Uint8Array.from(saved);
      }
    };
  }

  const api = { createPdfBuilder, pageSizeForPixels, SHORT_SIDE_PT, LONG_SIDE_PT, SUPPORTED_FORMATS };
  globalThis.WQXTPdfDoc = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();

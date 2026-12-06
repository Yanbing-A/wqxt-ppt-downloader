/* 运行时回归测试：node tests/runtime.test.js
 *
 * 在 vm 沙箱中加载真实的 dedupe.js、export-name.js 与 content.js，用模拟依赖
 * （chrome.runtime、fetch、DOM stub、可变 location.href）驱动 downloadZip/captureAll 实际执行。
 * 覆盖已确认缺陷与 META-1 元数据行为：
 *  1) 收集期间发生导航 → 不产出 ZIP、busy 恢复、过期结果不提交；
 *  2) 缩略图兜底/出处不明的图片不得参与内容去重（保守保留）；
 *  3) 课程/会话元数据 → ZIP/截图文件名、STATUS 一致性、回退与泛站名拒绝。 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const webcrypto = require('node:crypto').webcrypto;
const { buildPng, solidRgba } = require('./helpers/png.js');

const root = path.join(__dirname, '..');
const dedupeSrc = fs.readFileSync(path.join(root, 'dedupe.js'), 'utf8');
const exportNameSrc = fs.readFileSync(path.join(root, 'export-name.js'), 'utf8');
const pdfImageSrc = fs.readFileSync(path.join(root, 'pdf-image.js'), 'utf8');
const pdfDocSrc = fs.readFileSync(path.join(root, 'pdf-doc.js'), 'utf8');
const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
// 宿主侧真实 pdf-image：PDFLib stub 借用其真实 JPEG/PNG 扫描器校验嵌入请求
const hostImageApi = require('../pdf-image.js');

const URL_A = 'https://classroom.wqxt.cdut.edu.cn/livingroom?course_id=A&sub_id=1';
const URL_B = 'https://classroom.wqxt.cdut.edu.cn/livingroom?course_id=B&sub_id=1';
const ORIG1 = 'https://cdn.example.com/orig-1.png';
const ORIG2 = 'https://cdn.example.com/orig-2.png';
const THUMB1 = 'https://cdn.example.com/thumb-1.png';
const THUMB2 = 'https://cdn.example.com/thumb-2.png';

function pngBytes([r, g, b]) {
  return Uint8Array.from(buildPng({ width: 8, height: 8, rgba: solidRgba(8, 8, [r, g, b, 255]) }));
}

// 可观察的 Blob：保留 parts 供 ZIP 条目解析（真实 node:buffer Blob 不暴露内部结构）
class MockBlob {
  constructor(parts, options = {}) {
    this.parts = Array.from(parts, (p) => (p instanceof Uint8Array ? p : new Uint8Array(0)));
    this.type = options.type || '';
    this.size = this.parts.reduce((n, p) => n + p.length, 0);
  }

  async arrayBuffer() {
    const out = new Uint8Array(this.size);
    let off = 0;
    for (const p of this.parts) {
      out.set(p, off);
      off += p.length;
    }
    return out.buffer;
  }
}

function makeElement(recorded, tag) {
  const el = {
    tagName: tag,
    style: {},
    className: '',
    disabled: false,
    _listeners: {},
    classList: { add() {}, remove() {} },
    appendChild(child) { return child; },
    remove() {},
    addEventListener(type, fn) { (el._listeners[type] ||= []).push(fn); },
    click() { (el._listeners.click || []).forEach((fn) => fn()); },
    attachShadow() {
      return { innerHTML: '', getElementById: () => makeElement(recorded, 'div') };
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 120, height: 40, left: 0, top: 0 })
  };
  if (tag === 'a') {
    Object.defineProperty(el, 'download', {
      get() { return el._download || ''; },
      set(value) { el._download = value; recorded.downloadFilenames.push(value); }
    });
  }
  return el;
}

function createHarness({ initialUrl = URL_A, capture = null, timers = false } = {}) {
  const recorded = { downloadFilenames: [], fetchCalls: [], objectUrls: [], pdfPages: [] };
  const harness = {
    vueSlides: null,
    fetchBehavior: null,
    pageMeta: null,         // Vue 元数据桩：null（不可用）/ 对象 / () => 对象
    catalogueSession: null, // 目录当前项会话标签桩（.catalogue_name）
    title: '',              // document.title 桩
    locationHref: initialUrl,
    pdfSaveShouldFail: false // PDFLib stub 保存失败开关（测试注入）
  };

  // PDFLib stub：嵌入请求经宿主侧真实扫描器校验（损坏字节抛错），页面尺寸与顺序逐页记录
  const PDFLibStub = {
    PDFDocument: {
      create: async () => {
        const pages = [];
        return {
          async embedJpg(bytes) {
            const info = hostImageApi.scanJpeg(bytes);
            return { width: info.width, height: info.height };
          },
          async embedPng(bytes) {
            const info = hostImageApi.scanPng(bytes);
            return { width: info.width, height: info.height };
          },
          addPage(dims) {
            const page = { width: dims[0], height: dims[1], drawImage() {} };
            pages.push(page);
            recorded.pdfPages.push({ width: dims[0], height: dims[1] });
            return page;
          },
          async save() {
            if (harness.pdfSaveShouldFail) throw new Error('模拟：PDF 保存失败');
            return new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"
          }
        };
      }
    }
  };
  const HTMLCanvasElementStub = class HTMLCanvasElement {};

  class SandboxURL extends URL {
    static createObjectURL(blob) { recorded.objectUrls.push(blob); return 'blob:mock'; }
    static revokeObjectURL() {}
  }

  const onMessageListeners = [];
  const chrome = {
    runtime: {
      lastError: undefined,
      onMessage: { addListener: (fn) => onMessageListeners.push(fn) },
      sendMessage(message, cb) {
        setImmediate(() => {
          if (message && message.type === 'WQXT_GET_VUE_SLIDES') {
            // 支持"收集进行中发生导航"的模拟：回调内可改写 location
            const provided = typeof harness.vueSlides === 'function' ? harness.vueSlides() : harness.vueSlides;
            if (provided) { cb({ ok: true, slides: provided }); return; }
            cb({ ok: false, error: '页面中没有找到 PPT 数据' });
            return;
          }
          if (message && message.type === 'WQXT_GET_PAGE_META') {
            // 元数据桩：与幻灯片收集相互独立，支持回调内改写 location
            const provided = typeof harness.pageMeta === 'function' ? harness.pageMeta() : harness.pageMeta;
            if (provided) { cb({ ok: true, meta: provided }); return; }
            cb({ ok: false, error: '页面元数据不可用' });
            return;
          }
          if (message && message.type === 'WQXT_FETCH_IMAGE') {
            cb({ ok: false, error: '模拟：后台代取不可用' });
            return;
          }
          cb({ ok: false, error: '没有响应' });
        });
      }
    }
  };

  const document = {
    get title() { return harness.title || ''; },
    documentElement: makeElement(recorded, 'html'),
    body: makeElement(recorded, 'body'),
    querySelector(selector) {
      if (selector === '.catalogue-item .current-play' && harness.catalogueSession) {
        return {
          closest: (sel) => (sel === '.catalogue-item' ? {
            querySelector: (inner) => (inner === '.catalogue_name' ? { textContent: harness.catalogueSession } : null)
          } : null)
        };
      }
      if (selector === '#ppt_canvas' && harness.canvas) return harness.canvas;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '.note-ppt_item' && harness.captureItems) return harness.captureItems;
      return [];
    },
    createElement: (tag) => makeElement(recorded, tag)
  };

  const sandbox = {
    // 与宿主共享的类型（保证沙箱内外结构兼容）
    Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array, Int32Array,
    DataView, ArrayBuffer, TextEncoder, Blob: MockBlob, crypto: webcrypto,
    // URL 需要静态 createObjectURL（downloadBlob 使用），并保留 new URL(raw, base) 能力
    URL: SandboxURL, URLSearchParams,
    HTMLCanvasElement: HTMLCanvasElementStub,
    HTMLImageElement: class HTMLImageElement {},
    console: { debug() {}, log() {}, warn() {}, error() {} },
    setTimeout: (fn, delay) => {
      // 默认不驱动沙箱定时器（init 的 tick / SPA 监听）；截图用例需要 sleep(650) 真实推进
      if (!timers) return 0;
      const t = setTimeout(() => fn(), Math.min(delay || 0, 50));
      if (typeof t.unref === 'function') t.unref();
      return t;
    },
    setInterval: () => 0,
    clearTimeout() {},
    clearInterval() {},
    fetch: async (url, init) => {
      recorded.fetchCalls.push(String(url));
      if (!harness.fetchBehavior) throw new Error('模拟：网络不可用');
      return harness.fetchBehavior(String(url), init);
    },
    chrome,
    document,
    window: {},
    location: {
      get href() { return harness.locationHref; },
      set href(value) { harness.locationHref = value; },
      get search() {
        const i = harness.locationHref.indexOf('?');
        return i >= 0 ? harness.locationHref.slice(i) : '';
      }
    }
  };

  // 截图导出夹具：#ppt_canvas 返回真实 instanceof 的画布桩
  if (capture) {
    harness.canvas = new HTMLCanvasElementStub();
    harness.canvas.width = 100;
    harness.canvas.height = 60;
    harness.canvas.toBlob = (cb, type) => cb(new MockBlob([capture], { type: type || 'image/png' }));
    harness.captureItems = [makeElement(recorded, 'li')];
  }

  vm.createContext(sandbox);
  vm.runInContext(dedupeSrc, sandbox, { filename: 'dedupe.js' });
  vm.runInContext(exportNameSrc, sandbox, { filename: 'export-name.js' });
  sandbox.PDFLib = PDFLibStub; // pdf-doc 默认取全局 PDFLib → 注入记录型 stub
  vm.runInContext(pdfImageSrc, sandbox, { filename: 'pdf-image.js' });
  vm.runInContext(pdfDocSrc, sandbox, { filename: 'pdf-doc.js' });
  vm.runInContext(contentSrc, sandbox, { filename: 'content.js' });

  const sendCommand = (message) => new Promise((resolve) => {
    setImmediate(() => onMessageListeners[onMessageListeners.length - 1](message, {}, (response) => resolve(response)));
  });

  async function waitUntilIdle(timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = await sendCommand({ type: 'WQXT_STATUS' });
      if (status.ok && status.busy === false) return status;
      if (Date.now() > deadline) throw new Error('导出未在限时内结束（busy 未恢复）');
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  return { harness, recorded, sendCommand, waitUntilIdle };
}

// 从沙箱产出的 ZIP Blob 解出文件名列表（local file header: PK\x03\x04）
function zipEntryNames(recorded) {
  const blob = recorded.objectUrls[recorded.objectUrls.length - 1];
  assert.ok(blob, '应已生成 ZIP Blob');
  const names = [];
  for (const part of blob.parts) {
    if (part.length >= 30 && part[0] === 0x50 && part[1] === 0x4b && part[2] === 0x03 && part[3] === 0x04) {
      const nameLen = part[26] | (part[27] << 8);
      names.push(Buffer.from(part.subarray(30, 30 + nameLen)).toString('utf8'));
    }
  }
  return names;
}

// 取最后一个下载 Blob 的 PDF 字节（downloadBlob 以 Blob([pdfBytes]) 交付）
function lastPdfBlob(recorded) {
  const blob = recorded.objectUrls[recorded.objectUrls.length - 1];
  assert.ok(blob, '应已生成 PDF Blob');
  assert.equal(blob.type, 'application/pdf', 'PDF 下载应为 application/pdf');
  return blob.parts[0];
}

/* ---------- 缺陷 1：会话必须在收集前捕获 ---------- */

test('运行时回归：收集期间导航到课程 B → 不产出 ZIP、busy 恢复、过期结果不提交', async () => {
  const h = createHarness();
  const slidesA = [
    { pptimgurl: 'https://cdn.example.com/orig-a1.png', pptthumb: 'https://cdn.example.com/thumb-a1.png', switchTime: '00:01', created_sec: 0 },
    { pptimgurl: 'https://cdn.example.com/orig-a2.png', pptthumb: 'https://cdn.example.com/thumb-a2.png', switchTime: '00:02', created_sec: 1 }
  ];
  // 模拟竞态：collectSlides 进行中页面导航到课程 B，随后返回课程 A 的数据
  h.harness.vueSlides = () => {
    h.harness.locationHref = URL_B;
    return slidesA;
  };
  h.harness.fetchBehavior = async () => {
    throw new Error('模拟：不应走到图片读取');
  };

  const response = await h.sendCommand({ type: 'WQXT_ZIP', dedupe: false });
  assert.equal(response.ok, true, '命令应被受理');

  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false, 'busy 状态必须恢复');
  assert.equal(status.count, 0, '课程 A 的过期结果不得提交（提交时 URL 已变）');
  assert.deepEqual(h.recorded.downloadFilenames, [], '绝不产出 ZIP');
  assert.equal(h.recorded.fetchCalls.some((u) => u.includes('orig-a')), false, '中止后不得继续读取课程 A 的图片');
});

/* ---------- 缺陷 2：缩略图出处防护 ---------- */

const SLIDES_TWO_ORIGINALS = [
  { pptimgurl: ORIG1, pptthumb: THUMB1, switchTime: '00:01', created_sec: 0 },
  { pptimgurl: ORIG2, pptthumb: THUMB2, switchTime: '00:02', created_sec: 1 }
];

test('运行时回归：两张不同原页都兜底到相同缩略图字节 → 两页都保留', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  const bytes = pngBytes([200, 60, 20]);
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1 || url === ORIG2) throw new Error('模拟：原图读取失败');
    if (url === THUMB1 || url === THUMB2) return { ok: true, blob: async () => new MockBlob([bytes], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };

  await h.sendCommand({ type: 'WQXT_ZIP', dedupe: true });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.equal(h.recorded.downloadFilenames.length, 1, '应产出 1 个 ZIP');
  assert.deepEqual(
    zipEntryNames(h.recorded),
    ['slide-001.png', 'slide-002.png'],
    '相同缩略图兜底不得作为去重依据，两页都应保留'
  );
});

test('运行时回归：兜底缩略图与已取回原图字节相同 → 两页都保留', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  const originalBytes = pngBytes([43, 108, 176]);
  const otherThumbBytes = pngBytes([1, 2, 3]);
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1) return { ok: true, blob: async () => new MockBlob([originalBytes], { type: 'image/png' }) };
    if (url === ORIG2) throw new Error('模拟：原图读取失败');
    if (url === THUMB2) return { ok: true, blob: async () => new MockBlob([originalBytes], { type: 'image/png' }) }; // 与原图字节相同
    if (url === THUMB1) return { ok: true, blob: async () => new MockBlob([otherThumbBytes], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };

  await h.sendCommand({ type: 'WQXT_ZIP', dedupe: true });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.deepEqual(
    zipEntryNames(h.recorded),
    ['slide-001.png', 'slide-002.png'],
    '兜底缩略图不得与成功取回的原图互相去重'
  );
});

test('运行时回归：两张成功取回的原图字节完全相同 → 仅保留首张', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  const sameBytes = pngBytes([9, 99, 199]);
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1 || url === ORIG2) return { ok: true, blob: async () => new MockBlob([sameBytes], { type: 'image/png' }) };
    throw new Error('模拟：缩略图不应被读取');
  };

  await h.sendCommand({ type: 'WQXT_ZIP', dedupe: true });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.deepEqual(zipEntryNames(h.recorded), ['slide-001.png'], '已验证的相同原图应按字节级去重');
});

test('运行时回归：去重关闭时保持上游行为（相同原图也全部保留）', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  const sameBytes = pngBytes([9, 99, 199]);
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1 || url === ORIG2) return { ok: true, blob: async () => new MockBlob([sameBytes], { type: 'image/png' }) };
    throw new Error('模拟：缩略图不应被读取');
  };

  await h.sendCommand({ type: 'WQXT_ZIP', dedupe: false });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.deepEqual(
    zipEntryNames(h.recorded),
    ['slide-001.png', 'slide-002.png'],
    '未勾选去重时不得做任何内容比对'
  );
});

test('运行时回归：缩略图出处页面（full===thumb，mapItem 填充）相同字节 → 两页都保留', async () => {
  const h = createHarness();
  const sharedThumb = 'https://cdn.example.com/only-thumb.png';
  h.harness.vueSlides = [
    // mapItem 会用缩略图地址填充 full（full===thumb），内容出处无法证明为原图
    { pptimgurl: sharedThumb, pptthumb: sharedThumb, switchTime: '00:01', created_sec: 0 },
    { pptimgurl: sharedThumb, pptthumb: sharedThumb, switchTime: '00:02', created_sec: 1 }
  ];
  const bytes = pngBytes([66, 66, 66]);
  h.harness.fetchBehavior = async (url) => {
    if (url === sharedThumb) return { ok: true, blob: async () => new MockBlob([bytes], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };

  await h.sendCommand({ type: 'WQXT_ZIP', dedupe: true });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.deepEqual(
    zipEntryNames(h.recorded),
    ['slide-001.png', 'slide-002.png'],
    '出处不明的缩略图内容不得参与内容去重'
  );
});

/* ---------- META-1：课程/会话元数据与导出文件名 ---------- */

const META = { courseName: '岩浆岩岩石学(B)', subTitle: '2026-10-10第5-6节' };

test('运行时回归：Vue 元数据 → ZIP 文件名与 STATUS 会话一致', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  h.harness.pageMeta = META;
  const bytes1 = pngBytes([10, 20, 30]);
  const bytes2 = pngBytes([40, 50, 60]);
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1) return { ok: true, blob: async () => new MockBlob([bytes1], { type: 'image/png' }) };
    if (url === ORIG2) return { ok: true, blob: async () => new MockBlob([bytes2], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };

  await h.sendCommand({ type: 'WQXT_ZIP', dedupe: true });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.equal(status.course, '岩浆岩岩石学(B)', 'STATUS 应展示课程名');
  assert.equal(status.session, '2026-10-10第5-6节', 'STATUS 应展示会话标签');
  assert.deepEqual(
    h.recorded.downloadFilenames,
    ['岩浆岩岩石学(B)-2026-10-10第5-6节.zip'],
    '导出文件名必须与 STATUS 元数据一致'
  );
});

test('运行时回归：Vue 不可用时走目录当前项 + 标题后缀剥离', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  h.harness.pageMeta = null; // Vue 元数据不可用
  h.harness.catalogueSession = '2026-10-10第5-6节';
  h.harness.title = '岩浆岩岩石学(B)2026-10-10第5-6节';
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1) return { ok: true, blob: async () => new MockBlob([pngBytes([1, 2, 3])], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };

  await h.sendCommand({ type: 'WQXT_ZIP', dedupe: true });
  const status = await h.waitUntilIdle();
  assert.equal(status.course, '岩浆岩岩石学(B)', '标题去掉会话后缀应得到课程名');
  assert.equal(status.session, '2026-10-10第5-6节', '目录当前项应提供会话标签');
  assert.deepEqual(h.recorded.downloadFilenames, ['岩浆岩岩石学(B)-2026-10-10第5-6节.zip']);
});

test('运行时回归：泛站名 问渠学堂 不作为课程名 → 确定性回退', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  h.harness.pageMeta = { courseName: '问渠学堂', subTitle: '2026-10-10第5-6节' };
  h.harness.title = '问渠学堂2026-10-10第5-6节';
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1) return { ok: true, blob: async () => new MockBlob([pngBytes([7, 7, 7])], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };

  await h.sendCommand({ type: 'WQXT_ZIP', dedupe: true });
  const status = await h.waitUntilIdle();
  assert.equal(status.course, '', '问渠学堂 必须被拒绝，不作为课程名');
  assert.deepEqual(h.recorded.downloadFilenames, ['问渠课程-2026-10-10第5-6节.zip']);
});

test('运行时回归：元数据延迟加载 → 导出阶段刷新后可用', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  let calls = 0;
  h.harness.pageMeta = () => {
    calls += 1;
    return calls >= 2 ? META : null; // 首次（收集阶段）不可用，导出阶段可用
  };
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1) return { ok: true, blob: async () => new MockBlob([pngBytes([3, 2, 1])], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };

  await h.sendCommand({ type: 'WQXT_ZIP', dedupe: true });
  const status = await h.waitUntilIdle();
  assert.ok(calls >= 2, '收集与导出阶段应各自刷新元数据');
  assert.deepEqual(
    h.recorded.downloadFilenames,
    ['岩浆岩岩石学(B)-2026-10-10第5-6节.zip'],
    '导出阶段应刷新到延迟加载的元数据'
  );
});

test('运行时回归：截图导出文件名（课程-会话-截图.zip）', async () => {
  const h = createHarness({ capture: pngBytes([5, 5, 5]), timers: true });
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  h.harness.pageMeta = META;

  await h.sendCommand({ type: 'WQXT_CAPTURE', dedupe: false });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.deepEqual(
    h.recorded.downloadFilenames,
    ['岩浆岩岩石学(B)-2026-10-10第5-6节-截图.zip'],
    '截图导出应使用同一 builder 的 screenshot 形态'
  );
});

test('运行时回归：收集期间导航 → 元数据同样不得泄漏到文件名', async () => {
  const h = createHarness();
  h.harness.vueSlides = () => {
    h.harness.locationHref = URL_B; // 收集进行中导航
    return SLIDES_TWO_ORIGINALS;    // 返回课程 A 数据与 A 的元数据
  };
  h.harness.pageMeta = META;
  h.harness.fetchBehavior = async () => { throw new Error('模拟：不应走到图片读取'); };

  await h.sendCommand({ type: 'WQXT_ZIP', dedupe: true });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.deepEqual(h.recorded.downloadFilenames, [], '导航后不得产出任何文件名的 ZIP');
});

/* ---------- META-1 缺陷修复：初次检测元数据竞态（有界重试自动补齐） ---------- */

// 轮询 STATUS 直到会话标签出现（或超时），返回最后一次 STATUS
async function waitForSession(h, expected, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let status = null;
  for (;;) {
    status = await h.sendCommand({ type: 'WQXT_STATUS' });
    if (status.ok && status.session === expected) return status;
    if (Date.now() > deadline) return status;
    await new Promise((r) => setTimeout(r, 15));
  }
}

test('元数据重试：初次检测时 Vue 未挂载 → 自动补齐，无需手动重新检测', async () => {
  const h = createHarness({ timers: true });
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  let calls = 0;
  h.harness.pageMeta = () => {
    calls += 1;
    return calls >= 6 ? META : null; // 前 5 次不可用（模拟 Vue 延迟挂载），第 6 次起可用
  };
  h.harness.fetchBehavior = async () => { throw new Error('模拟：不应读到图片'); };

  const first = await h.sendCommand({ type: 'WQXT_STATUS' });
  assert.equal(first.session, '', '初次状态应为空（Vue 未挂载）');
  const status = await waitForSession(h, '2026-10-10第5-6节');
  assert.equal(status.session, '2026-10-10第5-6节', '必须在无人工干预下自动补齐');
  assert.equal(status.course, '岩浆岩岩石学(B)');
  assert.equal(status.count, 2, '幻灯片收集结果不受影响');
});

test('元数据重试：幻灯片收集成功而元数据延迟 → 两者最终都就绪', async () => {
  const h = createHarness({ timers: true });
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  let calls = 0;
  h.harness.pageMeta = () => {
    calls += 1;
    return calls >= 5 ? META : null;
  };
  h.harness.fetchBehavior = async () => { throw new Error('模拟：不应读到图片'); };

  const status = await waitForSession(h, '2026-10-10第5-6节');
  assert.equal(status.count, 2, '幻灯片数量保持不变');
  assert.equal(status.course, '岩浆岩岩石学(B)');
  assert.ok(calls <= 10, `重试应有界（实际 ${calls} 次注入）`);
});

test('元数据重试：始终不可用 → 回退不挂起，重试有界终止', async () => {
  const h = createHarness({ timers: true });
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  let calls = 0;
  h.harness.pageMeta = () => { calls += 1; return null; };
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1) return { ok: true, blob: async () => new MockBlob([pngBytes([8, 8, 8])], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };

  await h.sendCommand({ type: 'WQXT_ZIP', dedupe: false });
  const status = await h.waitUntilIdle(5000);
  assert.equal(status.busy, false, '导出必须正常结束（不挂起）');
  assert.deepEqual(h.recorded.downloadFilenames, ['问渠课程-PPT.zip'], '元数据缺失时使用确定性回退文件名');

  // 有界终止：先等重试链自然结束（≤8 次 × ~50ms），再验证注入次数不再增长（无无限轮询）
  await new Promise((r) => setTimeout(r, 800));
  const before = calls;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(calls, before, '重试必须有界终止（无无限轮询）');
});

test('元数据重试：重试期间 SPA 导航 → 旧/新课程元数据都不发布', async () => {
  const h = createHarness({ timers: true });
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  let calls = 0;
  h.harness.pageMeta = () => {
    calls += 1;
    if (calls === 2) h.harness.locationHref = URL_B; // 重试期间导航到课程 B
    return calls >= 3 ? { courseName: '课程B', subTitle: 'B会话' } : null; // 导航后 B 的元数据可用
  };
  h.harness.fetchBehavior = async () => { throw new Error('模拟：不应读到图片'); };

  await new Promise((r) => setTimeout(r, 400)); // 让检测与重试链充分执行
  const status = await h.sendCommand({ type: 'WQXT_STATUS' });
  assert.equal(status.busy, false);
  assert.equal(status.course, '', '课程 A 的元数据不得发布到课程 B 页面');
  assert.equal(status.session, '', '课程 B 的元数据也不得由中止的旧重试链发布');
  const before = calls;
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(calls - before <= 1, '导航后重试链必须终止');
});

test('元数据重试：弹窗先打开 → 后续 STATUS 显示补齐后的元数据', async () => {
  const h = createHarness({ timers: true });
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  let calls = 0;
  h.harness.pageMeta = () => {
    calls += 1;
    return calls >= 3 ? META : null;
  };
  h.harness.fetchBehavior = async () => { throw new Error('模拟：不应读到图片'); };

  // 弹窗先打开：首次 STATUS 元数据为空
  const first = await h.sendCommand({ type: 'WQXT_STATUS' });
  assert.equal(first.session, '');
  // 元数据补齐后，后续 STATUS 必须携带最新值
  const status = await waitForSession(h, '2026-10-10第5-6节');
  assert.equal(status.course, '岩浆岩岩石学(B)');
  assert.equal(status.session, '2026-10-10第5-6节');
});

/* ---------- PDF 导出（PDF-2）：与 downloadZip 同生命周期 ---------- */

// 双页原图夹具的默认取图行为：两页各返回可区分的 PNG
function pdfFetchBehavior(h, { bytes1 = pngBytes([10, 20, 30]), bytes2 = pngBytes([40, 50, 60]) } = {}) {
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1) return { ok: true, blob: async () => new MockBlob([bytes1], { type: 'image/png' }) };
    if (url === ORIG2) return { ok: true, blob: async () => new MockBlob([bytes2], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };
}

test('PDF 运行时：正常生成与下载（页数/顺序/PDF 文件头/busy 恢复）', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  h.harness.pageMeta = META;
  pdfFetchBehavior(h);

  const response = await h.sendCommand({ type: 'WQXT_PDF', dedupe: false });
  assert.equal(response.ok, true, 'WQXT_PDF 命令应被受理');
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false, 'busy 状态必须恢复');
  assert.deepEqual(h.recorded.downloadFilenames, ['岩浆岩岩石学(B)-2026-10-10第5-6节.pdf'], 'PDF 文件名须与元数据一致');
  const pdf = lastPdfBlob(h.recorded);
  assert.equal(String.fromCharCode(pdf[0], pdf[1], pdf[2], pdf[3], pdf[4]), '%PDF-', '产物应为 PDF 字节');
  // 夹具为 8×8 方形图（1:1）→ 每页 540×540；两页按添加顺序生成
  assert.deepEqual(h.recorded.pdfPages, [
    { width: 540, height: 540 },
    { width: 540, height: 540 }
  ], '两页应按添加顺序生成');
});

test('PDF 运行时：无元数据 → 确定性回退文件名', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  pdfFetchBehavior(h);
  await h.sendCommand({ type: 'WQXT_PDF', dedupe: false });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.deepEqual(h.recorded.downloadFilenames, ['问渠课程-PPT.pdf']);
});

test('PDF 运行时：去重开启 → 相同原图仅保留首次出现；关闭 → 全部保留', async () => {
  const sameBytes = pngBytes([9, 99, 199]);
  const on = createHarness();
  on.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  on.harness.fetchBehavior = async (url) => {
    if (url === ORIG1 || url === ORIG2) return { ok: true, blob: async () => new MockBlob([sameBytes], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };
  await on.sendCommand({ type: 'WQXT_PDF', dedupe: true });
  await on.waitUntilIdle();
  assert.deepEqual(on.recorded.pdfPages, [{ width: 540, height: 540 }], '开启去重 → 1 页');

  const off = createHarness();
  off.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  off.harness.fetchBehavior = async (url) => {
    if (url === ORIG1 || url === ORIG2) return { ok: true, blob: async () => new MockBlob([sameBytes], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };
  await off.sendCommand({ type: 'WQXT_PDF', dedupe: false });
  await off.waitUntilIdle();
  assert.deepEqual(off.recorded.pdfPages.length, 2, '关闭去重 → 2 页');
});

test('PDF 运行时：缩略图兜底不参与去重（相同缩略图字节两页都保留）', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  const bytes = pngBytes([200, 60, 20]);
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1 || url === ORIG2) throw new Error('模拟：原图读取失败');
    if (url === THUMB1 || url === THUMB2) return { ok: true, blob: async () => new MockBlob([bytes], { type: 'image/png' }) };
    throw new Error('模拟：未知地址');
  };
  await h.sendCommand({ type: 'WQXT_PDF', dedupe: true });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.deepEqual(h.recorded.pdfPages.length, 2, '缩略图兜底页必须保守保留');
});

test('PDF 运行时：部分页面失败 → 保留成功页并生成 PDF', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  h.harness.fetchBehavior = async (url) => {
    if (url === ORIG1) return { ok: true, blob: async () => new MockBlob([pngBytes([7, 8, 9])], { type: 'image/png' }) };
    if (url === ORIG2) return { ok: true, blob: async () => new MockBlob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'image/png' }) }; // 垃圾字节
    throw new Error('模拟：未知地址');
  };
  await h.sendCommand({ type: 'WQXT_PDF', dedupe: false });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false, 'busy 必须恢复');
  assert.deepEqual(h.recorded.pdfPages, [{ width: 540, height: 540 }], '仅成功页进入 PDF');
  assert.equal(h.recorded.downloadFilenames.length, 1, '部分失败仍应产出 PDF');
  const pdf = lastPdfBlob(h.recorded);
  assert.equal(String.fromCharCode(pdf[0], pdf[1], pdf[2], pdf[3]), '%PDF');
});

test('PDF 运行时：全部页面失败 → 不生成文件，busy 恢复', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  h.harness.fetchBehavior = async () => ({ ok: true, blob: async () => new MockBlob([new Uint8Array([1, 2, 3])], { type: 'image/png' }) });
  await h.sendCommand({ type: 'WQXT_PDF', dedupe: false });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.deepEqual(h.recorded.downloadFilenames, [], '全部失败不得产出 PDF');
  assert.deepEqual(h.recorded.pdfPages, [], '不得有任何页面');
});

test('PDF 运行时：收集期间导航 → 立即中止、不产出 PDF', async () => {
  const h = createHarness();
  h.harness.vueSlides = () => {
    h.harness.locationHref = URL_B;
    return SLIDES_TWO_ORIGINALS;
  };
  h.harness.fetchBehavior = async () => {
    throw new Error('模拟：不应走到图片读取');
  };
  await h.sendCommand({ type: 'WQXT_PDF', dedupe: false });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.deepEqual(h.recorded.downloadFilenames, [], '导航中止后不得产出 PDF');
  assert.deepEqual(h.recorded.pdfPages, []);
  assert.equal(h.recorded.fetchCalls.some((u) => u.includes('orig')), false, '中止后不得继续读取图片');
});

test('PDF 运行时：快速重复发起 → 第二次被明确拒绝', async () => {
  const h = createHarness({ timers: true });
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  // 用带闸门的取图放慢导出，保证 busy 窗口可观察
  let gate;
  const opened = new Promise((resolve) => {
    gate = resolve;
  });
  h.harness.fetchBehavior = async (url) => {
    await opened;
    return { ok: true, blob: async () => new MockBlob([pngBytes([3, 3, 3])], { type: 'image/png' }) };
  };
  const first = h.sendCommand({ type: 'WQXT_PDF', dedupe: false });
  await new Promise((r) => setTimeout(r, 30));
  const second = await h.sendCommand({ type: 'WQXT_PDF', dedupe: false });
  assert.equal(second.ok, false, 'busy 期间第二次发起必须被拒绝');
  assert.match(second.error, /已有导出在进行中/);
  gate();
  assert.equal((await first).ok, true);
  await h.waitUntilIdle();
});

test('PDF 运行时：保存失败 → 错误日志路径、不产出文件、busy 恢复', async () => {
  const h = createHarness();
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  h.harness.pdfSaveShouldFail = true;
  pdfFetchBehavior(h);
  await h.sendCommand({ type: 'WQXT_PDF', dedupe: false });
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false, '保存失败后 busy 必须恢复');
  assert.deepEqual(h.recorded.downloadFilenames, [], '保存失败不得产出下载');
});

test('PDF 运行时：导出快照不受中途更新影响，busy 期间 REFRESH 被拒绝', async () => {
  const h = createHarness({ timers: true });
  h.harness.vueSlides = SLIDES_TWO_ORIGINALS;
  let opened;
  const gate = new Promise((resolve) => {
    opened = resolve;
  });
  h.harness.fetchBehavior = async () => {
    await gate;
    return { ok: true, blob: async () => new MockBlob([pngBytes([5, 5, 5])], { type: 'image/png' }) };
  };

  const started = h.sendCommand({ type: 'WQXT_PDF', dedupe: false });
  await new Promise((r) => setTimeout(r, 30));
  // 导出进行中：REFRESH 必须被拒绝；模拟 SPA 更新页列表（不改变 URL，也不得影响本次快照）
  const refresh = await h.sendCommand({ type: 'WQXT_REFRESH' });
  assert.equal(refresh.ok, false, 'busy 期间 REFRESH 必须被拒绝');
  h.harness.vueSlides = [{ pptimgurl: 'https://cdn.example.com/late-1.png', created_sec: 0 }]; // 中途篡改上游数据
  opened();
  const status = await h.waitUntilIdle();
  assert.equal(status.busy, false);
  assert.equal((await started).ok, true);
  assert.equal(h.recorded.pdfPages.length, 2, '导出必须使用入口时的不可变快照');
  assert.equal(status.count, 2, '中途篡改不得影响已完成的快照导出');
});

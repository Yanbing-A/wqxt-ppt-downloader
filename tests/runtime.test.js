/* 运行时回归测试：node tests/runtime.test.js
 *
 * 在 vm 沙箱中加载真实的 dedupe.js 与 content.js，用模拟依赖
 * （chrome.runtime、fetch、DOM stub、可变 location.href）驱动 downloadZip 实际执行。
 * 覆盖两处已确认缺陷的行为级回归：
 *  1) 收集期间发生导航 → 不产出 ZIP、busy 恢复、过期结果不提交；
 *  2) 缩略图兜底/出处不明的图片不得参与内容去重（保守保留）。 */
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
const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');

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
    click() { el._listeners.click.forEach((fn) => fn()); },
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

function createHarness({ initialUrl = URL_A } = {}) {
  const recorded = { downloadFilenames: [], fetchCalls: [], objectUrls: [] };
  const harness = { vueSlides: null, fetchBehavior: null, locationHref: initialUrl };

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
    title: '课程A 回放 - 问渠学堂',
    documentElement: makeElement(recorded, 'html'),
    body: makeElement(recorded, 'body'),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => makeElement(recorded, tag)
  };

  const sandbox = {
    // 与宿主共享的类型（保证沙箱内外结构兼容）
    Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array, Int32Array,
    DataView, ArrayBuffer, TextEncoder, Blob: MockBlob, crypto: webcrypto,
    // URL 需要静态 createObjectURL（downloadBlob 使用），并保留 new URL(raw, base) 能力
    URL: SandboxURL, URLSearchParams,
    HTMLCanvasElement: class HTMLCanvasElement {},
    HTMLImageElement: class HTMLImageElement {},
    console: { debug() {}, log() {}, warn() {}, error() {} },
    setTimeout: () => 0,       // 沙箱内不驱动定时器（init 的 tick / SPA 监听）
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

  vm.createContext(sandbox);
  vm.runInContext(dedupeSrc, sandbox, { filename: 'dedupe.js' });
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

/* 问渠学堂 PPT 下载器 — content script
 *
 * 读取当前课程回放的 PPT 列表，支持：
 *  1) 从页面 Vue 组件数据读取原图地址（pptimgurl，优先级最高）
 *  2) 调用页面同源接口 /pptnote/v1/schedule/search-ppt
 *  3) 从左侧 .note-ppt_item 的缩略图/画布兜底
 *  4) 逐页点击 + 截图兜底
 *
 * 所有网络请求都复用当前浏览器会话；不读取、不保存、不上传任何登录凭据。
 */
(() => {
  'use strict';

  if (window.__WQXT_PPT_DOWNLOADER__) return;
  window.__WQXT_PPT_DOWNLOADER__ = true;

  const VERSION = '1.1.0';
  const state = {
    slides: [],
    source: '正在检测…',
    course: '',
    session: '',
    busy: false,
    mode: ''
  };

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const textOf = (el) => String(el?.textContent || '').replace(/\s+/g, ' ').trim();

  function absUrl(value) {
    if (!value) return '';
    const raw = String(value).trim();
    if (!raw || raw.startsWith('data:')) return raw;
    try {
      const url = new URL(raw, location.href);
      if (url.protocol === 'http:' && location.protocol === 'https:') url.protocol = 'https:';
      return url.href;
    } catch {
      return '';
    }
  }

  function safePart(value, fallback) {
    const cleaned = String(value || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
    return cleaned || fallback;
  }

  function courseName() {
    if (state.course) return state.course;
    const titleNode =
      $('.header-status-base') ||
      $('.header-status-title') ||
      $('.course-title') ||
      $('h1');
    let title = textOf(titleNode) || document.title.split(/\s+-\s+/)[0] || '';
    title = safePart(title.replace(/^回放\s*/, ''), '');
    // 泛站名（如 h1 的 问渠学堂）不作为课程名 → 视为缺失，由文件名/UI 走确定性回退
    if (!title || title === '问渠学堂') return '';
    state.course = title;
    return state.course;
  }

  // 会话元数据解析。优先级（已在认证页面核实）：
  //   1) Vue $data.courseName / $data.subTitle（经 MAIN world 独立消息，不依赖幻灯片收集成败）
  //   2) 目录当前播放项（.catalogue-item .current-play）→ 会话标签；document.title 去掉该后缀 → 课程名
  //   3) 既有课程名回退链（拒绝泛站名 问渠学堂）
  // 取不到就用空值（文件名/UI 走确定性回退），绝不猜测日期或节次。
  async function resolveSessionMeta() {
    let course = '';
    let session = '';
    try {
      const result = await sendMessage({ type: 'WQXT_GET_PAGE_META' });
      if (result?.ok && result.meta) {
        course = String(result.meta.courseName || '').trim();
        session = String(result.meta.subTitle || '').trim();
      }
    } catch {
      // 元数据不可用 → 走回退
    }
    if (!session) {
      const marker = $('.catalogue-item .current-play');
      const item = marker ? marker.closest('.catalogue-item') : null;
      session = item ? textOf($('.catalogue_name', item)) : '';
    }
    const title = String(document.title || '');
    if (!course && session && title.endsWith(session)) {
      course = title.slice(0, title.length - session.length);
    }
    if (!course) course = courseName();
    course = safePart(String(course).replace(/^回放\s*/, ''), '');
    if (course === '问渠学堂') course = '';
    return { course, session: safePart(session, '') };
  }

  // 刷新 state 中的会话元数据（UI 与导出快照共用）。
  // 同一 URL 内保守合并：新解析为空时保留既有非空值（既有值必然属于当前会话，
  // 导航时会由 SPA 监听/守卫清空），避免把即将由重试补齐的元数据提前抹掉。
  async function refreshSessionMeta() {
    const meta = await resolveSessionMeta();
    state.course = meta.course || state.course;
    state.session = meta.session || state.session;
    updatePanel();
    return { course: state.course, session: state.session };
  }

  // 初次检测时 Vue 可能尚未挂载（元数据为空）→ 有界重试自动补齐，
  // 用户无需手动点“重新检测”：最多 8 次、间隔 1 秒、导航立即放弃、拿到任一元数据即停。
  let metaRetryActive = false; // 防重复：同一时间只允许一条重试链
  const META_RETRY_MAX_ATTEMPTS = 8;
  const META_RETRY_INTERVAL_MS = 1000;
  async function ensureSessionMetaWithRetry() {
    if (metaRetryActive) return;
    metaRetryActive = true;
    try {
      const baselineUrl = location.href; // 重试链归属的会话基准
      for (let attempt = 1; attempt <= META_RETRY_MAX_ATTEMPTS; attempt += 1) {
        if (location.href !== baselineUrl) return; // 导航 → 立即放弃，绝不发布旧课程元数据
        try {
          const meta = await resolveSessionMeta();
          if (location.href !== baselineUrl) return; // await 期间导航
          if (meta.course || meta.session) {
            state.course = meta.course || state.course;
            state.session = meta.session || state.session;
            updatePanel(); // 元数据就绪 → 后续 WQXT_STATUS 即包含最新值
            return;
          }
        } catch {
          // 单次失败继续下一轮
        }
        if (attempt < META_RETRY_MAX_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, META_RETRY_INTERVAL_MS));
          if (location.href !== baselineUrl) return; // 等待期间导航
        }
      }
    } finally {
      metaRetryActive = false;
    }
  }

  function parseJsonObject(value) {
    if (!value) return null;
    if (typeof value === 'object') return value;
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  function mapItem(raw, index) {
    if (!raw || typeof raw !== 'object') return null;
    const content = parseJsonObject(raw.content) || parseJsonObject(raw.ppt_content) || {};
    const merged = { ...raw, ...(content && !Array.isArray(content) ? content : {}) };

    const full = absUrl(
      merged.pptimgurl ||
      merged.pptImgUrl ||
      merged.imgSrc ||
      merged.img_url ||
      merged.imgurl ||
      merged.image ||
      merged.url
    );
    const thumb = absUrl(
      merged.pptthumb ||
      merged.pptThumb ||
      merged.s_imgSrc ||
      merged.thumb ||
      merged.thumbnail ||
      merged.cover
    );
    const time =
      merged.switchTime ||
      merged.switch_time ||
      merged.time ||
      merged.created_at ||
      '';
    const sec = Number(
      merged.created_sec ??
      merged.createdSec ??
      merged.sort ??
      merged.order ??
      index
    );

    if (!full && !thumb) return null;
    return {
      order: index + 1,
      full: full || thumb,
      thumb: thumb || full,
      time: String(time || ''),
      sec: Number.isFinite(sec) ? sec : index
    };
  }

  function dedupeAndSort(slides) {
    const seen = new Set();
    const out = [];
    for (const slide of slides) {
      if (!slide?.full) continue;
      // 同一张图在不同时间点重复出现时仍是不同页，只有完全相同的条目才去重
      const key = `${slide.full}\u0000${slide.time || ''}\u0000${slide.sec}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(slide);
    }
    out.sort((a, b) => (a.sec - b.sec) || (a.order - b.order));
    out.forEach((slide, index) => {
      slide.order = index + 1;
    });
    return out;
  }

  /* ---------- 1. Vue 组件数据（由 background 注入主世界读取） ---------- */

  async function fromVue() {
    const result = await sendMessage({ type: 'WQXT_GET_VUE_SLIDES' });
    if (!result?.ok || !Array.isArray(result.slides) || !result.slides.length) return null;
    return result.slides.map(mapItem).filter(Boolean);
  }

  /* ---------- 2. 同源接口 ---------- */

  async function fromApi() {
    const query = new URLSearchParams(location.search);
    const courseId = query.get('course_id');
    const subId = query.get('sub_id');
    if (!courseId || !subId) return null;

    const all = [];
    for (let page = 1; page <= 10; page += 1) {
      const params = new URLSearchParams({
        course_id: courseId,
        sub_id: subId,
        page: String(page),
        per_page: '100'
      });
      const response = await fetch(`/pptnote/v1/schedule/search-ppt?${params.toString()}`, {
        credentials: 'include',
        headers: { Accept: 'application/json' }
      });
      if (!response.ok) return null;
      const data = await response.json().catch(() => null);
      if (!data || !Array.isArray(data.list)) return null;
      const codeOk = data.code === 0 || data.code === 200 || data.success === true;
      if (!codeOk) return null;
      all.push(...data.list);
      if (data.list.length < 100) break;
    }

    if (!all.length) return null;
    return all.map(mapItem).filter(Boolean);
  }

  /* ---------- 3. DOM 缩略图 ---------- */

  function imageSource(img) {
    if (!img) return '';
    const values = [
      img.currentSrc,
      img.getAttribute('src'),
      img.getAttribute('data-src'),
      img.getAttribute('data-original'),
      img.getAttribute('data-lazy-src'),
      img.dataset?.src,
      img.dataset?.original
    ];
    for (const value of values) {
      if (value && !isPlaceholder(value)) return value;
    }
    return '';
  }

  function isPlaceholder(value) {
    if (!value) return true;
    const lower = String(value).toLowerCase();
    return (
      lower.startsWith('data:image/gif') ||
      (lower.startsWith('data:image/svg') && lower.length < 300) ||
      lower.includes('placeholder') ||
      lower.includes('blank.gif') ||
      lower.includes('loading.gif')
    );
  }

  function fromDom() {
    let items = $$('.note-ppt_item');
    if (!items.length) items = $$('[class*="note-ppt_item"]');
    if (!items.length) return null;

    const slides = items.map((item, index) => {
      const img = $('img', item);
      const src = imageSource(img);
      const full =
        img?.getAttribute('data-original') ||
        img?.getAttribute('data-full') ||
        img?.dataset?.original ||
        img?.dataset?.full ||
        src;
      const order = parseInt(textOf($('.ppt_order', item)), 10);
      const time = textOf($('.ppt_time', item));
      if (!src && !full) return null;
      return {
        order: Number.isFinite(order) ? order : index + 1,
        full: absUrl(full),
        thumb: absUrl(src || full),
        time,
        sec: index
      };
    }).filter(Boolean);

    if (!slides.length) return null;
    return dedupeAndSort(slides);
  }

  /* ---------- 4. 画布兜底 ---------- */

  function visibleCanvases(filter) {
    return $$('canvas').filter((canvas) => {
      if (canvas.width < 100 || canvas.height < 60) return false;
      const rect = canvas.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 40) return false;
      return filter(rect);
    }).sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return ra.top - rb.top;
    });
  }

  function fromCanvas() {
    const canvases = visibleCanvases((rect) => rect.left < window.innerWidth * 0.45);
    if (!canvases.length) return null;
    return canvases.map((canvas, index) => {
      try {
        return {
          order: index + 1,
          full: canvas.toDataURL('image/png'),
          thumb: canvas.toDataURL('image/png'),
          time: '',
          sec: index
        };
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  function mainCanvas() {
    const direct = $('#ppt_canvas');
    if (direct instanceof HTMLCanvasElement) return direct;
    const canvases = visibleCanvases((rect) => rect.left > window.innerWidth * 0.2);
    if (canvases.length) return canvases[0];
    return direct instanceof HTMLImageElement ? direct : null;
  }

  /* ---------- 汇总检测 ---------- */

  async function ensureSidebar() {
    if ($$('.note-ppt_item').length) return true;
    const candidates = $$('li, div, span, button').filter((el) => {
      const label = textOf(el);
      if (label !== 'PPT') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.left < 130;
    });
    for (const candidate of candidates) {
      try {
        (candidate.closest('li') || candidate).click();
        await sleep(800);
        if ($$('.note-ppt_item').length) return true;
      } catch {
        // 忽略单个节点点击失败
      }
    }
    return false;
  }

  let collectToken = 0; // 并发检测防护：仅最新一次检测允许提交结果

  async function collectSlides(showLog = false) {
    const token = ++collectToken;
    const collectUrl = location.href; // 检测发起时的页面：仅令牌现行还不够，URL 也必须未变
    const attempts = [];

    try {
      const vueSlides = await fromVue();
      if (token !== collectToken || location.href !== collectUrl) return state.slides; // 过期结果不得提交
      if (vueSlides?.length) attempts.push({ source: '页面数据（原图）', slides: vueSlides });
    } catch (error) {
      console.debug('[问渠PPT] Vue 读取失败', error);
    }

    try {
      const apiSlides = await fromApi();
      if (token !== collectToken || location.href !== collectUrl) return state.slides;
      if (apiSlides?.length) attempts.push({ source: '课程接口（原图）', slides: apiSlides });
    } catch (error) {
      console.debug('[问渠PPT] 接口读取失败', error);
    }

    try {
      const domSlides = fromDom();
      if (domSlides?.length) attempts.push({ source: '左侧缩略图', slides: domSlides });
    } catch (error) {
      console.debug('[问渠PPT] DOM 读取失败', error);
    }

    // 会话元数据独立于幻灯片收集成败（延迟加载由后续检测或导出时再次刷新）
    if (token === collectToken && location.href === collectUrl) {
      try {
        await refreshSessionMeta();
      } catch {
        // 元数据失败不影响收集
      }
      if (token !== collectToken || location.href !== collectUrl) return state.slides;
      // 初次检测时 Vue 可能尚未挂载：有界重试自动补齐元数据（无需手动重新检测）
      if (!state.course && !state.session) ensureSessionMetaWithRetry();
    }

    let chosen = attempts[0] || null;
    // 优先选择能拿到原始图的来源
    if (attempts.some((item) => item.source.includes('原图'))) {
      chosen = attempts.find((item) => item.source.includes('原图'));
    }

    if (!chosen) {
      try {
        const canvasSlides = fromCanvas();
        if (canvasSlides?.length) chosen = { source: '页面画布', slides: canvasSlides };
      } catch {
        // 忽略
      }
    }

    if (!chosen) {
      const main = mainCanvas();
      if (main) {
        try {
          const dataUrl = main instanceof HTMLCanvasElement
            ? main.toDataURL('image/png')
            : absUrl(main.currentSrc || main.src);
          if (dataUrl) chosen = { source: '当前页画布', slides: [{ order: 1, full: dataUrl, thumb: dataUrl, time: '', sec: 0 }] };
        } catch {
          // 忽略
        }
      }
    }

    if (!chosen) {
      if (token !== collectToken || location.href !== collectUrl) return state.slides;
      state.slides = [];
      state.source = '未检测到 PPT';
      updatePanel();
      if (showLog) log('没有找到 PPT。请先展开左侧“PPT”栏，等缩略图加载后再点“重新检测”。', 'warn');
      return [];
    }

    if (token !== collectToken || location.href !== collectUrl) return state.slides; // 过期结果不得提交
    state.slides = dedupeAndSort(chosen.slides);
    state.source = chosen.source;
    updatePanel();
    if (showLog) log(`已检测到 ${state.slides.length} 页（${chosen.source}）`, 'ok');
    return state.slides;
  }

  /* ---------- 下载 ---------- */

  function extensionFromUrl(url) {
    try {
      const pathname = new URL(url).pathname;
      const match = pathname.match(/\.(png|jpe?g|webp|gif|bmp|svg)$/i);
      if (!match) return '.png';
      const ext = match[1].toLowerCase();
      return ext === 'jpeg' ? '.jpg' : `.${ext}`;
    } catch {
      return '.png';
    }
  }

  function extensionFromMime(type) {
    const map = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/webp': '.webp',
      'image/gif': '.gif',
      'image/bmp': '.bmp',
      'image/svg+xml': '.svg'
    };
    return map[String(type || '').toLowerCase()] || '';
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  function sendMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response || { ok: false, error: '没有响应' });
        });
      } catch (error) {
        resolve({ ok: false, error: String(error?.message || error) });
      }
    });
  }

  async function fetchImageBlob(url) {
    if (!url) throw new Error('空地址');

    try {
      const response = await fetch(url, { credentials: 'include', cache: 'force-cache' });
      if (response.ok) {
        const blob = await response.blob();
        const type = String(blob.type || '').toLowerCase();
        if (blob.size && (!type || type.startsWith('image/') || type === 'application/octet-stream')) {
          return blob;
        }
      }
    } catch {
      // 跨域失败时走后台代取
    }

    const result = await sendMessage({
      type: 'WQXT_FETCH_IMAGE',
      url,
      referrer: location.href
    });
    if (!result?.ok || !result.dataUrl) {
      throw new Error(result?.error || '图片读取失败');
    }
    const response = await fetch(result.dataUrl);
    return await response.blob();
  }

  /* ---------- 极简 ZIP（仅存储，不压缩，兼容中文文件名） ---------- */

  let crcTable = null;
  function getCrcTable() {
    if (crcTable) return crcTable;
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      crcTable[n] = c >>> 0;
    }
    return crcTable;
  }

  function crc32(bytes) {
    const table = getCrcTable();
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i += 1) {
      crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function dosDateTime(date = new Date()) {
    const year = Math.max(1980, date.getFullYear());
    const time =
      ((date.getHours() & 0x1f) << 11) |
      ((date.getMinutes() & 0x3f) << 5) |
      (Math.floor(date.getSeconds() / 2) & 0x1f);
    const day =
      (((year - 1980) & 0x7f) << 9) |
      (((date.getMonth() + 1) & 0x0f) << 5) |
      (date.getDate() & 0x1f);
    return { time, day };
  }

  function makeZip(files) {
    const encoder = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    const { time, day } = dosDateTime();

    for (const file of files) {
      const nameBytes = encoder.encode(file.name);
      const data = file.data;
      const crc = crc32(data);

      const local = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, time, true);
      lv.setUint16(12, day, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      local.set(nameBytes, 30);

      parts.push(local, data);
      central.push({ nameBytes, crc, size: data.length, offset });
      offset += local.length + data.length;
    }

    const centralParts = [];
    let centralSize = 0;
    for (const entry of central) {
      const header = new Uint8Array(46 + entry.nameBytes.length);
      const cv = new DataView(header.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, time, true);
      cv.setUint16(14, day, true);
      cv.setUint32(16, entry.crc, true);
      cv.setUint32(20, entry.size, true);
      cv.setUint32(24, entry.size, true);
      cv.setUint16(28, entry.nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, entry.offset, true);
      header.set(entry.nameBytes, 46);
      centralParts.push(header);
      centralSize += header.length;
    }

    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, central.length, true);
    ev.setUint16(10, central.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...parts, ...centralParts, end], { type: 'application/zip' });
  }

  // 导出期间的会话守卫：页面 URL 变化即视为课程/会话变化
  function sessionChanged(exportUrl) {
    return location.href !== exportUrl;
  }

  // 导出结束后，若检测被推迟（导出期间发生了导航），补检当前课程
  let pendingRecollection = false;
  function maybeRecollectAfterExport() {
    if (!pendingRecollection) return;
    pendingRecollection = false;
    state.course = '';
    state.session = '';
    collectSlides();
  }

  async function downloadZip(enableDedupe) {
    // 入口立即冻结本次导出选项
    const dedupeEnabled = Boolean(enableDedupe);
    // 在首个 await 之前同步占住 busy，防止并发导出
    if (state.busy) return;
    state.busy = true;
    state.mode = 'zip';
    setBusy(true);
    // 会话标识在首个异步操作之前捕获，作为整个导出的归属基准
    const exportUrl = location.href;
    // 整个异步生命周期（含收集与去重器初始化）都在 try/finally 内
    try {
      await collectSlides();

      // 收集完成后立即校验原始会话仍然有效：导航已发生则中止，绝不产出 ZIP
      if (sessionChanged(exportUrl)) {
        log('检测到课程页面已切换，本次导出已中止（避免生成混合课程的 ZIP）。', 'warn');
        return;
      }

      // 在已验证会话内刷新并捕获元数据（文件名归属本次导出会话）
      const meta = await refreshSessionMeta();
      if (sessionChanged(exportUrl)) {
        log('检测到课程页面已切换，本次导出已中止（避免生成混合课程的 ZIP）。', 'warn');
        return;
      }
      const course = meta.course;
      const session = meta.session;
      const slides = state.slides.slice();
      if (!slides.length) {
        log('没有可打包的幻灯片。', 'warn');
        return;
      }
      const dedupeApi = dedupeEnabled ? globalThis.WQXTDedupe : null;
      const deduper = dedupeApi ? dedupeApi.createSlideDeduper() : null;
      const total = slides.length;
      const files = [];
      let failed = 0;
      const failedPages = []; // 读取失败的原始页序号（≠ 重复页，绝不混计）
      let duplicated = 0;

      for (let index = 0; index < slides.length; index += 1) {
        // 异步操作前检查会话
        if (sessionChanged(exportUrl)) {
          log('检测到课程页面已切换，本次导出已中止（避免生成混合课程的 ZIP）。', 'warn');
          return;
        }
        const slide = slides[index]; // 只遍历快照
        setProgress(index + 1, total);
        setStatus(`正在读取 ${index + 1}/${total}…`);
        let blob = null;
        let fromFull = false; // 出处追踪：本次图片是否成功取自原图地址
        try {
          blob = await fetchImageBlob(slide.full);
          fromFull = true;
        } catch {
          if (slide.thumb && slide.thumb !== slide.full) {
            try {
              blob = await fetchImageBlob(slide.thumb);
            } catch {
              blob = null;
            }
          }
        }
        // 异步操作后再查一次（fetch 期间可能发生导航）
        if (sessionChanged(exportUrl)) {
          log('检测到课程页面已切换，本次导出已中止（避免生成混合课程的 ZIP）。', 'warn');
          return;
        }

        if (!blob) {
          failed += 1;
          failedPages.push(index + 1);
          continue;
        }

        const buffer = new Uint8Array(await blob.arrayBuffer());
        if (!buffer.length) {
          failed += 1;
          failedPages.push(index + 1);
          continue;
        }

        // 出处防护：只有"成功取回且地址不同于缩略图"的原图才参与内容去重。
        // 缩略图兜底图片、以及 mapItem 用缩略图地址填充 full 的页面（full===thumb）
        // 无法证明内容来自原图，一律保守保留，且不向去重器登记任何哈希。
        const verifiedOriginal = deduper && fromFull && slide.thumb !== slide.full;
        if (verifiedOriginal) {
          let verdict = { keep: true };
          try {
            verdict = await deduper.consider({ bytes: buffer, mime: blob.type });
          } catch {
            // 校验流程异常 → 保留图片
          }
          if (!verdict.keep) {
            duplicated += 1;
            continue;
          }
        }

        const ext = extensionFromMime(blob.type) || extensionFromUrl(slide.full);
        // 编号：勾选去重时对实际写入的图片连续编号；未勾选时保持上游按原始页序编号（失败页留空洞）
        const serial = dedupeEnabled ? files.length + 1 : index + 1;
        files.push({
          name: `slide-${String(serial).padStart(3, '0')}${ext}`,
          data: buffer
        });
      }

      // 生成 ZIP 前最后确认会话未变
      if (sessionChanged(exportUrl)) {
        log('检测到课程页面已切换，本次导出已中止（避免生成混合课程的 ZIP）。', 'warn');
        return;
      }

      if (!files.length) {
        log('ZIP 打包失败：一张图片也没能读取。请改用“逐页截图”。', 'error');
        return;
      }

      setStatus('正在生成 ZIP…');
      const zip = makeZip(files);
      // 文件名由纯函数模块统一生成（课程-会话 / 回退形态）
      const exportName = globalThis.WQXTExportName || null;
      const zipName = exportName
        ? exportName.buildExportFilename({ course, session, kind: 'zip' })
        : `${course || '问渠课程'}-PPT.zip`;
      downloadBlob(zip, zipName);
      if (dedupeEnabled) {
        const failedNote = failed ? `，第 ${failedPages.join('、')} 页读取失败` : '';
        log(
          `ZIP 已生成：${files.length} 页` +
          `${duplicated ? `，去除 ${duplicated} 张完全相同的重复页` : ''}` +
          `${failedNote}。`,
          failed ? 'warn' : 'ok'
        );
      } else {
        log(`ZIP 已生成：${files.length} 页${failed ? `，${failed} 页读取失败` : ''}。`, failed ? 'warn' : 'ok');
      }
      setProgress(total, total);
    } catch (error) {
      // 任何意外错误都不能把扩展锁死在 busy 状态
      log(`打包失败：${String(error?.message || error)}。可重试或改用“逐页截图”。`, 'error');
    } finally {
      state.busy = false;
      state.mode = '';
      setBusy(false);
      maybeRecollectAfterExport();
    }
  }

  async function captureAll(enableDedupe) {
    // 入口立即冻结选项，并在首个 await 之前同步占住 busy
    const dedupeEnabled = Boolean(enableDedupe);
    if (state.busy) return;
    state.busy = true;
    state.mode = 'capture';
    setBusy(true);
    log('正在逐页截图，请不要操作页面…', 'info');

    // 会话快照：原始 URL、去重器（元数据在会话校验后于 try 内捕获）
    const exportUrl = location.href;
    const dedupeApi = dedupeEnabled ? globalThis.WQXTDedupe : null;
    const deduper = dedupeApi ? dedupeApi.createSlideDeduper() : null;
    let duplicated = 0;
    const failedPages = [];
    let activeIndex = -1;
    let course = '';
    let session = '';

    try {
      await ensureSidebar();
      // 在已验证会话内刷新并捕获元数据（文件名归属本次截图会话）
      const meta = await refreshSessionMeta();
      if (sessionChanged(exportUrl)) {
        log('检测到课程页面已切换，本次截图已中止（避免生成混合课程的截图）。', 'warn');
        return;
      }
      course = meta.course;
      session = meta.session;
      if (sessionChanged(exportUrl)) {
        log('检测到课程页面已切换，本次截图已中止（避免生成混合课程的截图）。', 'warn');
        return;
      }
      const items = $$('.note-ppt_item'); // 初始列表快照，导航后不重查
      if (!items.length) throw new Error('左侧 PPT 列表未展开');

      activeIndex = items.findIndex((item) => {
        const mask = $('.ppt_mask', item);
        return mask && getComputedStyle(mask).display !== 'none';
      });
      const files = [];
      const total = items.length;

      for (let index = 0; index < total; index += 1) {
        // 异步操作前检查会话
        if (sessionChanged(exportUrl)) {
          log('检测到课程页面已切换，本次截图已中止（避免生成混合课程的截图）。', 'warn');
          return;
        }
        setProgress(index + 1, total);
        setStatus(`正在截图 ${index + 1}/${total}…`);
        items[index]?.click(); // 只点击快照中的元素
        await sleep(650);
        // 异步等待后再查一次（等待期间可能发生导航）
        if (sessionChanged(exportUrl)) {
          log('检测到课程页面已切换，本次截图已中止（避免生成混合课程的截图）。', 'warn');
          return;
        }

        const canvas = mainCanvas();
        let blob = null;
        let ext = '.png';
        if (canvas instanceof HTMLCanvasElement) {
          blob = await new Promise((resolve) => {
            try {
              canvas.toBlob((value) => resolve(value), 'image/png');
            } catch {
              resolve(null);
            }
          });
          if (!blob) {
            try {
              const dataUrl = canvas.toDataURL('image/png');
              blob = await (await fetch(dataUrl)).blob();
            } catch {
              blob = null;
            }
          }
        } else if (canvas instanceof HTMLImageElement) {
          const imageUrl = canvas.currentSrc || canvas.src;
          ext = extensionFromUrl(imageUrl);
          try {
            blob = await fetchImageBlob(imageUrl);
          } catch {
            blob = null;
          }
        }

        if (!blob) {
          failedPages.push(index + 1);
          continue;
        }
        const bytes = new Uint8Array(await blob.arrayBuffer());

        if (deduper) {
          let verdict = { keep: true };
          try {
            verdict = await deduper.consider({ bytes, mime: blob.type });
          } catch {
            // 校验流程异常 → 保留图片
          }
          if (!verdict.keep) {
            duplicated += 1;
            continue;
          }
        }

        const actualExt = extensionFromMime(blob.type) || ext;
        // 编号与 ZIP 打包一致：勾选去重 → 连续编号；未勾选 → 上游按原始页序编号
        const serial = dedupeEnabled ? files.length + 1 : index + 1;
        files.push({
          name: `slide-${String(serial).padStart(3, '0')}${actualExt}`,
          data: bytes
        });
      }

      // 仅当原课程仍处于活动状态时才恢复原选中页
      if (activeIndex >= 0 && !sessionChanged(exportUrl)) {
        items[activeIndex]?.click();
      }
      if (!files.length) throw new Error('没有截到任何页面');
      if (sessionChanged(exportUrl)) {
        log('检测到课程页面已切换，本次截图已中止（避免生成混合课程的截图）。', 'warn');
        return;
      }

      setStatus('正在生成 ZIP…');
      // 文件名由纯函数模块统一生成（课程-会话-截图 / 回退形态）
      const exportName = globalThis.WQXTExportName || null;
      const shotName = exportName
        ? exportName.buildExportFilename({ course, session, kind: 'screenshot' })
        : `${course || '问渠课程'}-PPT-截图.zip`;
      downloadBlob(makeZip(files), shotName);
      if (dedupeEnabled) {
        const failedNote = failedPages.length ? `，第 ${failedPages.join('、')} 页截图失败` : '';
        log(
          `逐页截图完成：${files.length}/${total} 页` +
          `${duplicated ? `，去除 ${duplicated} 张完全相同的重复页` : ''}` +
          `${failedNote}。`,
          failedPages.length ? 'warn' : 'ok'
        );
      } else {
        log(`逐页截图完成：${files.length}/${total} 页。`, 'ok');
      }
    } catch (error) {
      log(`逐页截图失败：${String(error?.message || error)}`, 'error');
    } finally {
      state.busy = false;
      state.mode = '';
      setBusy(false);
      maybeRecollectAfterExport();
    }
  }

  /* ---------- PDF 导出 ---------- */

  // 与 downloadZip 同一套生命周期：冻结选项 → busy → 会话守卫 → 快照 → 逐页 → 生成 → finally 恢复
  async function downloadPdf(enableDedupe) {
    const dedupeEnabled = Boolean(enableDedupe);
    if (state.busy) return;
    state.busy = true;
    state.mode = 'pdf';
    setBusy(true);
    const exportUrl = location.href;
    try {
      await collectSlides();
      if (sessionChanged(exportUrl)) {
        log('检测到课程页面已切换，本次导出已中止（避免生成混合课程的 PDF）。', 'warn');
        return;
      }

      const meta = await refreshSessionMeta();
      if (sessionChanged(exportUrl)) {
        log('检测到课程页面已切换，本次导出已中止（避免生成混合课程的 PDF）。', 'warn');
        return;
      }
      const course = meta.course;
      const session = meta.session;
      const slides = state.slides.slice();
      if (!slides.length) {
        log('没有可导出的幻灯片。', 'warn');
        return;
      }

      const pdfDocApi = globalThis.WQXTPdfDoc || null;
      const imageApi = globalThis.WQXTImageToPdf || null;
      if (!pdfDocApi || !imageApi) {
        log('PDF 模块未加载，无法导出 PDF。', 'error');
        return;
      }
      const builder = await pdfDocApi.createPdfBuilder();
      const dedupeApi = dedupeEnabled ? globalThis.WQXTDedupe : null;
      const deduper = dedupeApi ? dedupeApi.createSlideDeduper() : null;
      const total = slides.length;
      const failedPages = []; // 读取/转换失败的原始页序号（≠ 重复页，绝不混计）
      let duplicated = 0;
      let animatedPages = 0;

      for (let index = 0; index < slides.length; index += 1) {
        // 异步操作前检查会话
        if (sessionChanged(exportUrl)) {
          log('检测到课程页面已切换，本次导出已中止（避免生成混合课程的 PDF）。', 'warn');
          return;
        }
        const slide = slides[index]; // 只遍历快照
        setProgress(index + 1, total);
        setStatus(`正在读取 ${index + 1}/${total}…`);
        let blob = null;
        let fromFull = false;
        try {
          blob = await fetchImageBlob(slide.full);
          fromFull = true;
        } catch {
          if (slide.thumb && slide.thumb !== slide.full) {
            try {
              blob = await fetchImageBlob(slide.thumb);
            } catch {
              blob = null;
            }
          }
        }
        // 异步操作后再查一次（fetch 期间可能发生导航）
        if (sessionChanged(exportUrl)) {
          log('检测到课程页面已切换，本次导出已中止（避免生成混合课程的 PDF）。', 'warn');
          return;
        }

        if (!blob) {
          failedPages.push(index + 1);
          continue;
        }
        const buffer = new Uint8Array(await blob.arrayBuffer());
        if (!buffer.length) {
          failedPages.push(index + 1);
          continue;
        }

        // 出处防护与 ZIP 一致：仅成功取回且异于缩略图地址的原图参与去重（判定用原始字节）
        const verifiedOriginal = deduper && fromFull && slide.thumb !== slide.full;
        if (verifiedOriginal) {
          let verdict = { keep: true };
          try {
            verdict = await deduper.consider({ bytes: buffer, mime: blob.type });
          } catch {
            // 校验流程异常 → 保留图片
          }
          if (!verdict.keep) {
            duplicated += 1;
            continue;
          }
        }

        // 转换 + 嵌入：任一步失败即计为该页失败，不产生空白页
        let prepared = null;
        try {
          prepared = await imageApi.prepare({ bytes: buffer, mime: blob.type });
        } catch {
          failedPages.push(index + 1);
          continue;
        }
        try {
          await builder.addImage({ bytes: prepared.bytes, format: prepared.format });
          if (prepared.animated) animatedPages += 1;
        } catch {
          // 直嵌失败（损坏/极少数解析差异）→ 尝试浏览器解码转 PNG 兜底；仍失败计失败页
          if (!prepared.direct) {
            failedPages.push(index + 1);
            continue;
          }
          try {
            const converted = await prepared.convertToPng();
            await builder.addImage({ bytes: converted.bytes, format: converted.format });
          } catch {
            failedPages.push(index + 1);
            continue;
          }
        }
      }

      // 生成 PDF 前最后确认会话未变
      if (sessionChanged(exportUrl)) {
        log('检测到课程页面已切换，本次导出已中止（避免生成混合课程的 PDF）。', 'warn');
        return;
      }
      if (!builder.pageCount) {
        log('PDF 导出失败：一张图片也没能处理。请改用“逐页截图”。', 'error');
        return;
      }

      setStatus('正在生成 PDF…');
      const exportName = globalThis.WQXTExportName || null;
      const pdfName = exportName
        ? exportName.buildExportFilename({ course, session, kind: 'pdf' })
        : `${course || '问渠课程'}-PPT.pdf`;
      const pdfBytes = await builder.save();
      downloadBlob(new Blob([pdfBytes], { type: 'application/pdf' }), pdfName);
      const failedNote = failedPages.length ? `，第 ${failedPages.join('、')} 页处理失败` : '';
      const animatedNote = animatedPages ? `，动图页保留首帧（${animatedPages} 页）` : '';
      if (dedupeEnabled) {
        log(
          `PDF 已生成：${builder.pageCount} 页` +
          `${duplicated ? `，去除 ${duplicated} 张完全相同的重复页` : ''}` +
          `${animatedNote}${failedNote}。`,
          failedPages.length ? 'warn' : 'ok'
        );
      } else {
        log(`PDF 已生成：${builder.pageCount} 页${animatedNote}${failedNote}。`, failedPages.length ? 'warn' : 'ok');
      }
      setProgress(total, total);
    } catch (error) {
      // 任何意外错误都不能把扩展锁死在 busy 状态
      log(`PDF 导出失败：${String(error?.message || error)}。可重试或改用“逐页截图”。`, 'error');
    } finally {
      state.busy = false;
      state.mode = '';
      setBusy(false);
      maybeRecollectAfterExport();
    }
  }

  /* ---------- 浮动面板 ---------- */

  let panel = null;
  let els = null;

  function buildPanel() {
    if (panel) return;
    const host = document.createElement('div');
    host.id = 'wqxt-ppt-downloader-host';
    host.style.all = 'initial';
    const shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        * { box-sizing: border-box; }
        .panel {
          position: fixed; right: 22px; bottom: 22px; width: 330px;
          z-index: 2147483647;
          color: #eaf2ff;
          background: linear-gradient(155deg, rgba(16, 33, 58, .98), rgba(10, 20, 36, .99));
          border: 1px solid rgba(120, 180, 255, .28);
          border-radius: 16px;
          box-shadow: 0 18px 55px rgba(0, 0, 0, .42), inset 0 1px 0 rgba(255,255,255,.06);
          font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
          overflow: hidden;
        }
        .head { display: flex; gap: 10px; align-items: center; padding: 13px 14px 10px; }
        .badge {
          width: 35px; height: 35px; border-radius: 10px; flex: 0 0 auto;
          display: grid; place-items: center;
          background: linear-gradient(145deg, #2b7fff, #1554c7);
          box-shadow: 0 6px 16px rgba(33, 112, 255, .35);
          font-weight: 800; font-size: 12px; letter-spacing: .5px; color: #fff;
        }
        .titles { min-width: 0; flex: 1; }
        .titles b { display: block; font-size: 14px; font-weight: 700; letter-spacing: .2px; }
        .titles span { display: block; color: #8fa9c9; font-size: 11px; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .min {
          all: unset; cursor: pointer; width: 24px; height: 24px; border-radius: 7px;
          color: #9db4d3; display: grid; place-items: center; font-size: 15px;
        }
        .min:hover { background: rgba(255,255,255,.08); color: #fff; }
        .meta { display: flex; gap: 8px; padding: 0 14px 9px; }
        .pill {
          font-size: 11px; color: #bcd6ff; background: rgba(46, 124, 255, .14);
          border: 1px solid rgba(83, 150, 255, .22); border-radius: 999px; padding: 3px 9px;
          max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        .meta-line { display: flex; align-items: baseline; gap: 8px; padding: 0 14px 8px; min-height: 14px; }
        .meta-course {
          flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
          font-size: 11px; color: #8fa9c9; cursor: default;
        }
        .meta-session {
          flex: 0 0 auto; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
          font-size: 10px; color: #6f87a4; cursor: default;
        }
        .bar { height: 3px; margin: 0 14px 10px; background: rgba(255,255,255,.07); border-radius: 99px; overflow: hidden; }
        .bar i { display: block; width: 0%; height: 100%; background: linear-gradient(90deg, #3b8dff, #58e0c0); transition: width .25s ease; }
        .actions { display: grid; grid-template-columns: 1fr; gap: 8px; padding: 0 14px; }
        .opt {
          display: flex; gap: 7px; align-items: center;
          font-size: 11px; color: #8fa9c9; cursor: pointer; user-select: none;
          padding: 0 2px; margin-top: -2px;
        }
        .opt:hover { color: #bcd6ff; }
        .opt input {
          margin: 0; width: 12px; height: 12px; flex: 0 0 auto; cursor: pointer;
          accent-color: #2f86ff;
        }
        .opt input:focus-visible { outline: 2px solid #7cb1ff; outline-offset: 2px; }
        .opt input:disabled { cursor: not-allowed; }
        button {
          all: unset; cursor: pointer; text-align: center; border-radius: 9px;
          padding: 9px 10px; font-size: 12px; font-weight: 650; color: #dbe9ff;
          background: rgba(255,255,255,.075); border: 1px solid rgba(255,255,255,.09);
          transition: background .15s, transform .05s;
        }
        button:hover { background: rgba(255,255,255,.13); }
        button:active { transform: translateY(1px); }
        button:disabled { opacity: .45; cursor: not-allowed; }
        button.primary {
          color: #fff; background: linear-gradient(145deg, #2f86ff, #1b62df);
          border-color: rgba(130, 190, 255, .45); box-shadow: 0 6px 18px rgba(28, 100, 235, .28);
        }
        button.primary:hover { background: linear-gradient(145deg, #3d93ff, #2470ec); }
        button.wide { grid-column: 1 / -1; }
        .foot { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px 12px; gap: 8px; }
        .link { all: unset; cursor: pointer; font-size: 11px; color: #8fc0ff; }
        .link:hover { color: #c5ddff; }
        .hint { font-size: 10px; color: #6f87a4; }
        .log {
          margin: 0 14px 13px; padding: 8px 9px; max-height: 65px; overflow: auto;
          font-size: 11px; line-height: 1.4; color: #9bb4d2;
          background: rgba(0,0,0,.2); border: 1px solid rgba(255,255,255,.05); border-radius: 8px;
          white-space: pre-wrap; word-break: break-word;
        }
        .log.ok { color: #7ce3bc; }
        .log.warn { color: #ffd18a; }
        .log.error { color: #ff9b9b; }
        .mini {
          position: fixed; right: 22px; bottom: 22px; z-index: 2147483647;
          width: 44px; height: 44px; border-radius: 13px; cursor: pointer;
          display: grid; place-items: center; color: #fff; font-weight: 800; font-size: 11px;
          background: linear-gradient(145deg, #2b7fff, #1554c7);
          box-shadow: 0 10px 26px rgba(0,0,0,.4); border: 1px solid rgba(150,200,255,.4);
        }
        .hidden { display: none !important; }
      </style>
      <div class="panel hidden" id="panel">
        <div class="head">
          <div class="badge">PPT</div>
          <div class="titles"><b>问渠 PPT 下载器</b><span id="sub">正在检测幻灯片…</span></div>
          <button class="min" id="min" title="收起">—</button>
        </div>
        <div class="meta">
          <span class="pill" id="count">0 页</span>
          <span class="pill" id="source">检测中</span>
        </div>
        <div class="meta-line">
          <span class="meta-course" id="meta-course"></span>
          <span class="meta-session" id="meta-session" hidden></span>
        </div>
        <div class="bar"><i id="bar"></i></div>
        <div class="actions">
          <button class="primary" id="zip">打包下载 ZIP</button>
          <label class="opt" title="仅去除内容完全相同的幻灯片，保留首次出现的页面。内容相似但不完全相同的幻灯片不会被去除。">
            <input type="checkbox" id="dedupe">去除不同时间出现的相同幻灯片
          </label>
          <button id="pdf">下载 PDF</button>
          <button id="capture">逐页截图（打包下载失效时可使用此功能）</button>
        </div>
        <div class="foot">
          <button class="link" id="refresh">重新检测</button>
          <span class="hint">仅下载本课程</span>
        </div>
        <div class="log" id="log">打开课程回放后，会自动读取左侧 PPT。</div>
      </div>
      <div class="mini" id="mini" title="展开下载器">PPT</div>
    `;

    document.documentElement.appendChild(host);
    panel = shadow;
    els = {
      host,
      panel: shadow.getElementById('panel'),
      mini: shadow.getElementById('mini'),
      min: shadow.getElementById('min'),
      sub: shadow.getElementById('sub'),
      count: shadow.getElementById('count'),
      source: shadow.getElementById('source'),
      metaCourse: shadow.getElementById('meta-course'),
      metaSession: shadow.getElementById('meta-session'),
      bar: shadow.getElementById('bar'),
      log: shadow.getElementById('log'),
      zip: shadow.getElementById('zip'),
      dedupe: shadow.getElementById('dedupe'),
      pdf: shadow.getElementById('pdf'),
      capture: shadow.getElementById('capture'),
      refresh: shadow.getElementById('refresh')
    };

    els.min.addEventListener('click', () => {
      els.panel.classList.add('hidden');
      els.mini.classList.remove('hidden');
    });
    els.mini.addEventListener('click', () => {
      els.mini.classList.add('hidden');
      els.panel.classList.remove('hidden');
    });
    els.zip.addEventListener('click', () => downloadZip(els.dedupe.checked));
    els.pdf.addEventListener('click', () => downloadPdf(els.dedupe.checked));
    els.capture.addEventListener('click', () => captureAll(els.dedupe.checked));
    els.refresh.addEventListener('click', async () => {
      log('正在重新检测…', 'info');
      setStatus('正在检测幻灯片…');
      await collectSlides(true);
    });
  }

  function log(message, type = '') {
    if (!els) return;
    els.log.textContent = String(message || '');
    els.log.className = `log ${type}`.trim();
  }

  function setStatus(message) {
    if (els) els.sub.textContent = String(message || '');
  }

  function setProgress(done, total) {
    if (!els) return;
    const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    els.bar.style.width = `${percent}%`;
  }

  function setBusy(busy) {
    if (!els) return;
    for (const button of [els.zip, els.pdf, els.capture, els.refresh]) {
      button.disabled = busy;
    }
    els.dedupe.disabled = busy; // 导出期间冻结并禁用选项
    if (!busy) setStatus(`${state.slides.length} 页 · ${state.source}`);
  }

  function updatePanel() {
    if (!els) return;
    els.count.textContent = `${state.slides.length} 页`;
    els.source.textContent = state.source;
    els.source.title = state.source;
    // 课程名（左）/会话标签（右，缺失时隐藏）——textContent 安全渲染
    els.metaCourse.textContent = state.course || '';
    els.metaCourse.title = state.course || '';
    els.metaSession.textContent = state.session || '';
    els.metaSession.title = state.session || '';
    els.metaSession.hidden = !state.session;
    if (!state.busy) setStatus(`${state.slides.length} 页 · ${state.source}`);
  }

  async function handlePopupCommand(message, sendResponse) {
    if (!message || typeof message !== 'object') return;
    switch (message.type) {
      case 'WQXT_STATUS':
        sendResponse({
          ok: true,
          count: state.slides.length,
          source: state.source,
          course: state.course,
          session: state.session,
          busy: state.busy,
          version: VERSION
        });
        break;
      case 'WQXT_REFRESH':
        if (state.busy) {
          sendResponse({ ok: false, error: '已有导出在进行中，请等待完成' });
          break;
        }
        await collectSlides(true);
        sendResponse({ ok: true, count: state.slides.length, source: state.source });
        break;
      case 'WQXT_ZIP':
        // 已有导出进行中时返回显式错误，而不是假成功
        if (state.busy) {
          sendResponse({ ok: false, error: '已有导出在进行中，请等待完成' });
          break;
        }
        sendResponse({ ok: true });
        downloadZip(Boolean(message.dedupe)); // 弹窗显式传递勾选状态
        break;
      case 'WQXT_PDF':
        if (state.busy) {
          sendResponse({ ok: false, error: '已有导出在进行中，请等待完成' });
          break;
        }
        sendResponse({ ok: true });
        downloadPdf(Boolean(message.dedupe));
        break;
      case 'WQXT_CAPTURE':
        if (state.busy) {
          sendResponse({ ok: false, error: '已有导出在进行中，请等待完成' });
          break;
        }
        sendResponse({ ok: true });
        captureAll(Boolean(message.dedupe));
        break;
      default:
        sendResponse({ ok: false, error: '未知命令' });
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;
    if (!String(message.type || '').startsWith('WQXT_')) return false;
    if (message.type === 'WQXT_STATUS' || message.type === 'WQXT_REFRESH' ||
        message.type === 'WQXT_ZIP' || message.type === 'WQXT_PDF' || message.type === 'WQXT_CAPTURE') {
      handlePopupCommand(message, sendResponse);
      return true;
    }
    return false;
  });

  async function init() {
    buildPanel();

    let attempts = 0;
    const tick = async () => {
      attempts += 1;
      const slides = await collectSlides();
      if (slides.length) {
        setStatus(`${slides.length} 页 · ${state.source}`);
        log(`已就绪：${slides.length} 页（${state.source}）。优先点“打包下载 ZIP”。`, 'ok');
        return;
      }
      if (attempts < 15) {
        setTimeout(tick, 2000);
      } else {
        setStatus('未检测到 PPT');
        log('没有找到 PPT。请展开左侧“PPT”并等缩略图加载，然后点“重新检测”。', 'warn');
      }
    };
    setTimeout(tick, 600);

    // 页面是 SPA，切换课程/小节后重新检测；导出进行中则推迟，避免替换导出快照
    let lastUrl = location.href;
    setInterval(() => {
      if (location.href === lastUrl) return;
      lastUrl = location.href;
      if (state.busy) {
        // 推迟新课程的检测，导出结束后由 maybeRecollectAfterExport 补检
        pendingRecollection = true;
        return;
      }
      state.course = '';
      state.session = '';
      collectSlides();
    }, 1500);
  }

  init();
})();

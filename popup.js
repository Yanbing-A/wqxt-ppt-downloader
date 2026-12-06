/* 问渠学堂 PPT 下载器 — popup */
(() => {
  'use strict';

  const els = {
    dot: document.getElementById('dot'),
    status: document.getElementById('status'),
    count: document.getElementById('count'),
    source: document.getElementById('source'),
    bar: document.getElementById('bar'),
    course: document.getElementById('course'),
    session: document.getElementById('session'),
    zip: document.getElementById('zip'),
    dedupe: document.getElementById('dedupe'),
    pdf: document.getElementById('pdf'),
    capture: document.getElementById('capture'),
    refresh: document.getElementById('refresh'),
    version: document.getElementById('version')
  };

  let activeTabId = null;
  let busy = false;
  let pollTimer = null;

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  // 导出进行期间轮询页面 busy 状态，结束后恢复控件
  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(async () => {
      const result = await sendToTab({ type: 'WQXT_STATUS' });
      if (!result.ok) {
        // 内容脚本不可用（页面已关闭/刷新）→ 恢复控件，避免弹窗被永久禁用
        stopPolling();
        setBusy(false);
        setStatus('与页面失去连接，请重新打开页面后重试', 'warn');
        return;
      }
      setBusy(Boolean(result.busy));
      if (!result.busy) {
        stopPolling();
        refreshStatus();
      }
    }, 1000);
  }

  function setDot(kind) {
    els.dot.className = `dot ${kind || ''}`.trim();
  }

  function setBusy(value) {
    busy = value;
    for (const button of [els.zip, els.pdf, els.capture, els.refresh]) {
      button.disabled = value;
    }
    els.dedupe.disabled = value; // 导出期间冻结并禁用选项
  }

  function setStatus(message, kind) {
    els.status.textContent = message;
    setDot(kind);
  }

  function sendToTab(message) {
    return new Promise((resolve) => {
      if (!activeTabId) {
        resolve({ ok: false, error: '没有活动标签页' });
        return;
      }
      chrome.tabs.sendMessage(activeTabId, message, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false, error: '没有响应' });
      });
    });
  }

  async function refreshStatus() {
    setStatus('正在读取课程页面…', '');
    const result = await sendToTab({ type: 'WQXT_STATUS' });
    if (!result.ok) {
      setStatus('请先打开课程回放页面', 'warn');
      els.count.textContent = '0 页';
      els.source.textContent = '—';
      els.course.textContent = '在 classroom.wqxt.cdut.edu.cn 打开一节回放后再试。';
      setBusy(true);
      return;
    }

    setBusy(Boolean(result.busy));
    // 打开弹窗时导出已在进行（例如从页面面板发起）→ 持续跟踪直到结束
    if (result.busy) startPolling();
    setStatus(result.count ? `已检测到 ${result.count} 页` : '暂未检测到 PPT', result.count ? 'ok' : 'warn');
    els.count.textContent = `${result.count || 0} 页`;
    els.source.textContent = result.source || '—';
    els.source.title = result.source || '';
    els.course.textContent = result.course || '';
    els.course.title = result.course || '';
    // 会话标签：缺失时隐藏（textContent 安全渲染，不拼 HTML）
    els.session.textContent = result.session || '';
    els.session.title = result.session || '';
    els.session.hidden = !result.session;
    if (result.version) els.version.textContent = `v${result.version}`;
  }

  async function command(message, pendingText) {
    if (busy) return;
    // 立即禁用控件与勾选框，防止重复发起
    setBusy(true);
    setStatus(pendingText, '');
    const result = await sendToTab(message);
    if (!result.ok) {
      // 提交失败（含内容脚本提示"已有导出在进行中"）→ 立即恢复控件
      setStatus(result.error || '命令发送失败', 'err');
      setBusy(false);
      return;
    }
    if (message.type === 'WQXT_REFRESH') {
      await refreshStatus();
    } else {
      // ZIP / 截图：轮询页面状态直到导出结束
      startPolling();
    }
  }

  els.zip.addEventListener('click', () =>
    command({ type: 'WQXT_ZIP', dedupe: els.dedupe.checked }, '正在启动打包…'));
  els.pdf.addEventListener('click', () =>
    command({ type: 'WQXT_PDF', dedupe: els.dedupe.checked }, '正在启动 PDF 导出…'));
  els.capture.addEventListener('click', () =>
    command({ type: 'WQXT_CAPTURE', dedupe: els.dedupe.checked }, '正在启动截图…'));
  els.refresh.addEventListener('click', () => command({ type: 'WQXT_REFRESH' }, '正在重新检测…'));

  (async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tabs[0]?.id || null;
    if (!tabs[0]?.url?.includes('classroom.wqxt.cdut.edu.cn/livingroom')) {
      setStatus('请先打开课程回放页面', 'warn');
      els.course.textContent = '在 classroom.wqxt.cdut.edu.cn 打开一节回放后再试。';
      setBusy(true);
      return;
    }
    await refreshStatus();
  })().catch((error) => {
    setStatus(`初始化失败：${String(error?.message || error)}`, 'err');
  });
})();

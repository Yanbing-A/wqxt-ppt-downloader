/* 问渠学堂 PPT 下载器 — 导出文件名生成（纯函数，无 DOM/chrome 依赖）
 *
 * buildExportFilename({ course, session, kind })：
 *   kind 'zip'        → 完整元数据：`课程-会话.zip`；缺会话：`课程-PPT.zip`；全缺：`问渠课程-PPT.zip`
 *   kind 'screenshot' → 完整元数据：`课程-会话-截图.zip`；缺会话：`课程-PPT-截图.zip`；全缺同上
 *   kind 'pdf'        → 完整元数据：`课程-会话.pdf`；缺会话：`课程-PPT.pdf`；全缺：`问渠课程-PPT.pdf`
 * 规则：保留中文与合法标点；清洗 Windows 非法字符/保留名/尾部点空格；
 *       超长时优先截断课程段（保留完整会话段），按 Unicode 码点截断不破坏字符；
 *       元数据缺失时使用确定性回退，不猜测日期或节次。
 *
 * 同时供浏览器（全局 WQXTExportName）与 Node 测试（module.exports）使用。
 */
(() => {
  'use strict';

  const FALLBACK_COURSE = '问渠课程';
  const MAX_FILENAME_LENGTH = 120; // 文件名总长上限（按码点计）
  const MAX_COURSE_LENGTH = 60;    // 课程段初始上限
  const MIN_COURSE_LENGTH = 8;     // 截断后课程段下限（保证可读）

  // Windows 保留设备名（不区分大小写）
  const RESERVED_NAMES = new Set([
    'CON', 'PRN', 'AUX', 'NUL',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
  ]);

  // 按码点截断，不破坏代理对/组合字符
  function truncateCodePoints(text, maxLen) {
    const chars = Array.from(text);
    if (chars.length <= maxLen) return text;
    return chars.slice(0, maxLen).join('');
  }

  // 清洗单段：非法字符→'_'、压缩空白、按码点截断、去尾部点与空格
  function sanitizePart(text, maxLen) {
    let cleaned = String(text ?? '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim();
    cleaned = truncateCodePoints(cleaned, maxLen);
    cleaned = cleaned.replace(/[.\s]+$/u, '');
    return cleaned;
  }

  function isReservedName(name) {
    return RESERVED_NAMES.has(name.toUpperCase());
  }

  // kind → 该 kind 的固定尾巴（会话缺失时含 '-PPT' 中缀，与历史命名兼容）
  function tailFor(kind, sessionPart) {
    if (sessionPart) {
      return kind === 'screenshot' ? `-${sessionPart}-截图` : `-${sessionPart}`;
    }
    return kind === 'screenshot' ? '-PPT-截图' : '-PPT';
  }

  // kind → 扩展名（未知 kind 一律按 zip 处理，保持向后兼容）
  const EXT_FOR = { zip: '.zip', screenshot: '.zip', pdf: '.pdf' };

  function buildExportFilename({ course, session, kind = 'zip' } = {}) {
    const normalizedKind = kind === 'screenshot' || kind === 'pdf' ? kind : 'zip';
    const sessionPart = sanitizePart(session, MAX_FILENAME_LENGTH);
    const tail = tailFor(normalizedKind, sessionPart);
    const ext = EXT_FOR[normalizedKind];

    let coursePart = sanitizePart(course, MAX_COURSE_LENGTH) || FALLBACK_COURSE;
    if (isReservedName(coursePart)) coursePart = `_${coursePart}`;

    // 总长超限时只收缩课程段，完整保留会话段
    let usable = MAX_FILENAME_LENGTH - tail.length - ext.length;
    if (usable < MIN_COURSE_LENGTH) usable = MIN_COURSE_LENGTH;
    if (Array.from(coursePart).length > usable) {
      coursePart = sanitizePart(truncateCodePoints(coursePart, usable), usable) || FALLBACK_COURSE;
    }

    let stem = `${coursePart}${tail}`;
    if (isReservedName(stem)) stem = `_${stem}`;
    return `${stem}${ext}`;
  }

  const api = { buildExportFilename, sanitizePart, isReservedName, FALLBACK_COURSE };
  globalThis.WQXTExportName = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();

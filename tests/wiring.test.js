/* 导出选项接线契约测试：node tests/wiring.test.js
 *
 * content.js / popup 依赖 chrome.* 与 DOM，无法在 Node 中直接执行。
 * 这里以"源代码契约"方式验证关键接线（选项传递、冻结、编号、busy 恢复），
 * 作为轻量补充；真实浏览器行为仍须按 README 手动清单验证，Node 测试不冒充浏览器覆盖。 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const content = read('content.js');
const popupJs = read('popup.js');
const popupHtml = read('popup.html');
const popupCss = read('popup.css');

// UI 标签文案由需求修正案指定：主界面不得出现技术词汇（保守去重/SHA-256/像素级去重等），
// 技术术语仅允许出现在 README、源码注释与技术文档中。
const LABEL = '去除不同时间出现的相同幻灯片';
const FORBIDDEN_IN_UI = ['保守去重', 'SHA-256', '像素级去重'];
const TOOLTIP = '仅去除内容完全相同的幻灯片，保留首次出现的页面。内容相似但不完全相同的幻灯片不会被去除。';

/* ---------- 面板（content.js 内置 UI） ---------- */

test('面板：勾选框位于 ZIP 按钮下方，默认未勾选，带说明 tooltip；PDF 按钮位于勾选框与截图之间', () => {
  const zipPos = content.indexOf('<button class="primary" id="zip">');
  const inputPos = content.indexOf('<input type="checkbox" id="dedupe"');
  const pdfPos = content.indexOf('<button id="pdf"');
  const capturePos = content.indexOf('<button id="capture"');
  assert.ok(zipPos >= 0 && inputPos >= 0 && pdfPos >= 0 && capturePos >= 0, '四个元素都应存在');
  assert.ok(zipPos < inputPos && inputPos < pdfPos && pdfPos < capturePos, '顺序应为 ZIP → 勾选框 → PDF → 截图');
  assert.ok(content.includes(LABEL), '应使用约定文案');
  assert.ok(!/id="dedupe"[^>]*checked/.test(content), '默认不得勾选');
  assert.ok(content.includes(TOOLTIP), '应包含 tooltip 文案');
});

test('面板：点击按钮时读取勾选状态；setBusy 同步禁用勾选框', () => {
  assert.match(content, /els\.zip\.addEventListener\('click', \(\) => downloadZip\(els\.dedupe\.checked\)\)/);
  assert.match(content, /els\.pdf\.addEventListener\('click', \(\) => downloadPdf\(els\.dedupe\.checked\)\)/);
  assert.match(content, /els\.capture\.addEventListener\('click', \(\) => captureAll\(els\.dedupe\.checked\)\)/);
  assert.match(content, /els\.dedupe\.disabled = busy;/);
  assert.match(content, /for \(const button of \[els\.zip, els\.pdf, els\.capture, els\.refresh\]\)/, 'setBusy 应同时禁用 PDF 按钮');
});

test('content script：弹窗命令显式携带选项', () => {
  assert.match(content, /case 'WQXT_ZIP':[\s\S]{0,300}?downloadZip\(Boolean\(message\.dedupe\)\)/);
  assert.match(content, /case 'WQXT_PDF':[\s\S]{0,300}?downloadPdf\(Boolean\(message\.dedupe\)\)/);
  assert.match(content, /case 'WQXT_CAPTURE':[\s\S]{0,300}?captureAll\(Boolean\(message\.dedupe\)\)/);
});

/* ---------- 选项冻结与去重器构建 ---------- */

test('导出函数在开头冻结选项，且仅在启用时创建去重器', () => {
  const zipFn = content.slice(content.indexOf('async function downloadZip'), content.indexOf('async function captureAll'));
  const capFn = content.slice(content.indexOf('async function captureAll'), content.indexOf('/* ---------- 浮动面板'));
  for (const [name, body] of [['downloadZip', zipFn], ['captureAll', capFn]]) {
    assert.match(body, /const dedupeEnabled = Boolean\(enableDedupe\);/, `${name} 应冻结选项`);
    assert.match(body, /const dedupeApi = dedupeEnabled \? globalThis\.WQXTDedupe : null;/, `${name} 仅在启用时引用去重模块`);
    assert.match(body, /const deduper = dedupeApi \? dedupeApi\.createSlideDeduper\(\) : null;/, `${name} 仅在启用时创建去重器`);
  }
});

test('未启用去重时不做哈希或解码（deduper 为 null 即短路全部比对）', () => {
  // consider() 只在 deduper 存在时被调用
  assert.match(content, /if \(deduper\) \{[\s\S]{0,200}?deduper\.consider/);
});

/* ---------- 编号与失败页区分 ---------- */

test('编号双模式：启用=连续编号，未启用=上游按原始页序编号', () => {
  assert.ok(content.includes('const serial = dedupeEnabled ? files.length + 1 : index + 1;'),
    '应同时保留 index+1（上游）与 files.length+1（连续）两种编号');
});

test('读取失败与重复排除严格区分计数', () => {
  const zipFn = content.slice(content.indexOf('async function downloadZip'), content.indexOf('async function captureAll'));
  assert.match(zipFn, /failedPages\.push\(index \+ 1\);/, '失败应记录原始页序号');
  assert.match(zipFn, /duplicated \+= 1;/, '重复单独计数');
  // 失败分支先于去重分支（失败绝不计入 duplicated）
  const failPos = zipFn.indexOf('failedPages.push(index + 1);');
  const dupPos = zipFn.indexOf('duplicated += 1;');
  assert.ok(failPos > 0 && dupPos > failPos, '失败分支应出现在去重分支之前');
  assert.match(zipFn, /第 \$\{failedPages\.join\('、'\)\} 页读取失败/, '启用去重时应报告失败页序号');
});

test('未启用去重时保持上游日志与编号行为', () => {
  const zipFn = content.slice(content.indexOf('async function downloadZip'), content.indexOf('async function captureAll'));
  assert.match(zipFn, /log\(`ZIP 已生成：\$\{files\.length\} 页\$\{failed \? `，\$\{failed\} 页读取失败` : ''\}。`, failed \? 'warn' : 'ok'\);/,
    '未启用时日志应与上游一致');
});

/* ---------- busy 状态恢复 ---------- */

test('downloadZip / captureAll 均以 try/finally 恢复 busy，异常不会锁死扩展', () => {
  for (const fnName of ['async function downloadZip', 'async function captureAll']) {
    const start = content.indexOf(fnName);
    const body = content.slice(start, start + 6000);
    assert.match(body, /try \{/, `${fnName} 应有 try`);
    assert.match(body, /\} finally \{[\s\S]{0,120}?state\.busy = false;[\s\S]{0,120}?setBusy\(false\);/, `${fnName} 应在 finally 恢复 busy`);
  }
});

/* ---------- popup 接线 ---------- */

test('popup：勾选框存在、默认未勾选、样式紧凑', () => {
  assert.ok(popupHtml.includes('<input type="checkbox" id="dedupe">'), 'popup.html 应有勾选框');
  assert.ok(!/id="dedupe"[^>]*checked/.test(popupHtml), '默认不得勾选');
  assert.ok(popupHtml.includes(LABEL), '应使用约定文案');
  assert.ok(popupHtml.includes(TOOLTIP), '应包含 tooltip 文案');
  assert.match(popupCss, /\.opt \{[\s\S]*?font-size: 11px;/, '应为紧凑次要文字样式');
  assert.match(popupCss, /\.opt input:focus-visible/, '应保留可见的键盘焦点指示');
});

test('主界面（面板 + 弹窗）不得出现技术词汇', () => {
  // 只检查用户可见的标签文本所在行；源码注释允许技术词汇
  for (const term of FORBIDDEN_IN_UI) {
    assert.ok(!content.includes(term), `content.js 用户界面中不应出现「${term}」`);
    assert.ok(!popupHtml.includes(term), `popup.html 用户界面中不应出现「${term}」`);
    assert.ok(!popupJs.includes(term), `popup.js 用户界面中不应出现「${term}」`);
  }
});

test('popup：发送命令时显式携带勾选状态，busy 时禁用勾选框', () => {
  assert.match(popupJs, /type: 'WQXT_ZIP', dedupe: els\.dedupe\.checked/);
  assert.match(popupJs, /type: 'WQXT_PDF', dedupe: els\.dedupe\.checked/);
  assert.match(popupJs, /type: 'WQXT_CAPTURE', dedupe: els\.dedupe\.checked/);
  assert.match(popupJs, /els\.dedupe\.disabled = value;/);
  assert.match(popupJs, /for \(const button of \[els\.zip, els\.pdf, els\.capture, els\.refresh\]\)/, 'popup setBusy 应同时禁用 PDF 按钮');
  assert.ok(popupHtml.includes('<button class="ghost" id="pdf">下载 PDF</button>'), 'popup 应有 PDF 按钮');
  const zipPos = popupHtml.indexOf('id="zip"');
  const inputPos = popupHtml.indexOf('id="dedupe"');
  const pdfPos = popupHtml.indexOf('id="pdf"');
  const capturePos = popupHtml.indexOf('id="capture"');
  assert.ok(zipPos < inputPos && inputPos < pdfPos && pdfPos < capturePos, 'popup 顺序应为 ZIP → 勾选框 → PDF → 截图');
});

/* ---------- P0：导出生命周期与 SPA 导航隔离 ---------- */

test('快速重复点击防护：busy 在首个 await 之前同步占住', () => {
  for (const fnName of ['async function downloadZip', 'async function captureAll']) {
    const body = content.slice(content.indexOf(fnName), content.indexOf(fnName) + 7000)
      .replace(/^\s*\/\/.*$/gm, ''); // 剥离行注释，避免命中注释文本里的 "await"
    const busyPos = body.indexOf('state.busy = true;');
    const firstAwaitPos = body.indexOf('await ');
    assert.ok(busyPos > 0, `${fnName} 应设置 busy`);
    assert.ok(firstAwaitPos > busyPos, `${fnName} 必须在首个 await 之前同步占住 busy，防止并发导出`);
    assert.match(body, /if \(state\.busy\) return;/, `${fnName} 应拒绝并发进入`);
  }
});

test('不可变导出快照：复制页列表、快照课程元数据、只遍历快照', () => {
  const zipFn = content.slice(content.indexOf('async function downloadZip'), content.indexOf('async function captureAll'));
  assert.match(zipFn, /const exportUrl = location\.href;/);
  assert.match(zipFn, /const meta = await refreshSessionMeta\(\);/);
  assert.match(zipFn, /const course = meta\.course;/);
  assert.match(zipFn, /const session = meta\.session;/);
  assert.match(zipFn, /const slides = state\.slides\.slice\(\);/);
  assert.match(zipFn, /for \(let index = 0; index < slides\.length; index \+= 1\) \{/);
  assert.match(zipFn, /const slide = slides\[index\];/);
  assert.match(zipFn, /buildExportFilename\(\{ course, session, kind: 'zip' \}\)/, 'ZIP 文件名必须经统一 builder 生成');
  assert.equal(/courseName\(\)/.test(zipFn), false, '导出快照的课程元数据必须来自 resolveSessionMeta');
});

test('会话守卫：异步操作前后检测 URL，课程切换即中止导出', () => {
  const zipFn = content.slice(content.indexOf('async function downloadZip'), content.indexOf('async function captureAll'));
  const capFn = content.slice(content.indexOf('async function captureAll'), content.indexOf('/* ---------- 浮动面板'));
  assert.ok((zipFn.match(/sessionChanged\(exportUrl\)/g) || []).length >= 3, 'downloadZip 应有多处会话守卫');
  assert.match(zipFn, /已中止/);
  assert.ok((capFn.match(/sessionChanged\(exportUrl\)/g) || []).length >= 4, 'captureAll 应有多处会话守卫');
  assert.match(capFn, /buildExportFilename\(\{ course, session, kind: 'screenshot' \}\)/, '截图文件名必须经统一 builder 生成');
  // 仅当原课程仍处于活动状态才恢复原选中页
  assert.match(capFn, /activeIndex >= 0 && !sessionChanged\(exportUrl\)/);
  // 截图只点击快照中的元素，不重查 DOM
  assert.match(capFn, /items\[index\]\?\.click\(\);/);
  assert.equal(/freshItems/.test(capFn), false, '不得在循环中重查页面元素列表');
});

test('SPA 监听：导出期间推迟收集，导出结束后补检', () => {
  assert.match(content, /if \(state\.busy\) \{[\s\S]{0,80}?pendingRecollection = true;/);
  assert.match(content, /function maybeRecollectAfterExport\(\)/);
  assert.ok((content.match(/maybeRecollectAfterExport\(\);/g) || []).length >= 2, '两个导出函数都应触发补检');
});

test('collectSlides 并发防护：过期结果不得提交', () => {
  assert.match(content, /const token = \+\+collectToken;/);
  assert.match(content, /const collectUrl = location\.href;/, '检测发起时应记录页面 URL');
  assert.match(content, /if \(token !== collectToken \|\| location\.href !== collectUrl\) return state\.slides;/);
});

/* ---------- 发布门禁：会话前移与缩略图出处 ---------- */

test('会话 URL 在首个 await 之前捕获，收集后立即校验', () => {
  const zipFn = content.slice(content.indexOf('async function downloadZip'), content.indexOf('async function captureAll'));
  // 统一在剥离行注释后的正文上取位置，避免注释文本与坐标混用干扰
  const stripped = zipFn.replace(/^\s*\/\/.*$/gm, '');
  const capturePos = stripped.indexOf('const exportUrl = location.href;');
  const firstAwaitPos = stripped.indexOf('await ');
  const validatePos = stripped.indexOf('if (sessionChanged(exportUrl))');
  assert.ok(capturePos > 0, '应捕获 exportUrl');
  assert.ok(firstAwaitPos > capturePos, 'exportUrl 必须在首个 await 之前捕获');
  assert.ok(validatePos > firstAwaitPos, '收集完成后必须立即校验会话');
  const metaPos = stripped.indexOf('const meta = await refreshSessionMeta();');
  const coursePos = stripped.indexOf('const course = meta.course;');
  assert.ok(metaPos > validatePos && coursePos > metaPos, '课程元数据必须在会话校验之后捕获');
});

test('缩略图出处防护：仅成功取回且异于缩略图地址的原图参与去重', () => {
  const zipFn = content.slice(content.indexOf('async function downloadZip'), content.indexOf('async function captureAll'));
  assert.match(zipFn, /let fromFull = false;/);
  assert.match(zipFn, /fromFull = true;/);
  assert.match(zipFn, /const verifiedOriginal = deduper && fromFull && slide\.thumb !== slide\.full;/);
  assert.match(zipFn, /if \(verifiedOriginal\) \{[\s\S]{0,200}?deduper\.consider/, '兜底/缩略图不得进入去重器');
});

/* ---------- P1：弹窗 busy 一致性 ---------- */

test('已有导出进行中：命令返回显式错误而非假成功', () => {
  assert.match(content, /case 'WQXT_ZIP':[\s\S]{0,200}?state\.busy\) \{[\s\S]{0,120}?ok: false, error: '已有导出在进行中/);
  assert.match(content, /case 'WQXT_PDF':[\s\S]{0,160}?state\.busy\) \{[\s\S]{0,120}?ok: false, error: '已有导出在进行中/);
  assert.match(content, /case 'WQXT_CAPTURE':[\s\S]{0,160}?state\.busy\) \{[\s\S]{0,120}?ok: false, error: '已有导出在进行中/);
  assert.match(content, /case 'WQXT_REFRESH':[\s\S]{0,160}?state\.busy\) \{[\s\S]{0,120}?ok: false, error: '已有导出在进行中/);
  // 消息监听白名单包含 WQXT_PDF
  assert.match(content, /message\.type === 'WQXT_ZIP' \|\| message\.type === 'WQXT_PDF' \|/);
});

test('popup：立即禁用、提交失败恢复、轮询 busy、失联恢复', () => {
  assert.match(popupJs, /function startPolling\(\)/);
  assert.match(popupJs, /function stopPolling\(\)/);
  // 立即禁用控件后再发送命令
  assert.match(popupJs, /setBusy\(true\);[\s\S]{0,80}?const result = await sendToTab\(message\);/);
  // 提交失败立即恢复控件
  assert.match(popupJs, /setStatus\(result\.error \|\| '命令发送失败', 'err'\);[\s\S]{0,60}?setBusy\(false\);/);
  // 内容脚本失联时恢复控件，避免弹窗被永久禁用
  assert.match(popupJs, /stopPolling\(\);[\s\S]{0,80}?setBusy\(false\);/);
  // 导出结束后停止轮询并刷新状态
  assert.match(popupJs, /if \(!result\.busy\) \{[\s\S]{0,80}?stopPolling\(\);/);
  // 打开弹窗时导出已在进行 → 立即开始轮询跟踪
  assert.match(popupJs, /if \(result\.busy\) startPolling\(\);/);
});

/* ---------- META-1：会话元数据 UI 与安全渲染 ---------- */

test('会话元数据接线：STATUS 携带 session，双端 UI 用 textContent 安全渲染', () => {
  assert.match(content, /session: state\.session/, 'WQXT_STATUS 必须携带会话标签');
  // 浮动面板 meta 行：课程左 / 会话右，textContent 渲染，缺失时隐藏
  assert.match(content, /id="meta-course"/);
  assert.match(content, /id="meta-session"/);
  assert.match(content, /els\.metaCourse\.textContent = state\.course \|\| '';/);
  assert.match(content, /els\.metaSession\.hidden = !state\.session;/);
  // popup meta 行
  assert.match(popupHtml, /id="course"/);
  assert.match(popupHtml, /id="session"/);
  assert.match(popupJs, /els\.session\.textContent = result\.session \|\| '';/);
  assert.match(popupJs, /els\.session\.hidden = !result\.session;/);
  // 元数据为不可信页面内容：必须用 textContent，不得 innerHTML 拼接
  assert.equal(/innerHTML/.test(popupJs), false, 'popup 不得用 innerHTML 渲染元数据');
  assert.ok(!/els\.metaCourse\.innerHTML/.test(content), '面板不得用 innerHTML 渲染元数据');
  // 布局：同一行 flex，课程可伸缩省略，会话固定不缩
  assert.match(popupCss, /\.meta-line \{[\s\S]*?display: flex;/);
  assert.match(popupCss, /\.meta-course \{[\s\S]*?text-overflow: ellipsis;/);
  assert.match(popupCss, /\.meta-session \{[\s\S]*?max-width: 45%;/);
});

test('元数据有界重试：自动补齐、防重复链、导航即停', () => {
  assert.match(content, /async function ensureSessionMetaWithRetry\(\)/, '应有有界重试链');
  assert.match(content, /if \(metaRetryActive\) return;/, '防重复链');
  assert.match(content, /META_RETRY_MAX_ATTEMPTS = 8;/, '重试必须有界（8 次上限）');
  assert.match(content, /if \(location\.href !== baselineUrl\) return;/, '导航后立即放弃（不得发布旧元数据）');
  assert.match(content, /if \(!state\.course && !state\.session\) ensureSessionMetaWithRetry\(\);/, '初次检测元数据缺失时自动启动重试');
});

/* ---------- 无新增权限 / 无偏好存储 ---------- */

test('不引入持久化偏好存储与新增权限', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.permissions, ['activeTab', 'scripting'], '权限应与上游一致');
  assert.equal(
    manifest.content_scripts[0].js.join(','),
    'dedupe.js,export-name.js,vendor/pdf-lib.min.js,pdf-image.js,pdf-doc.js,content.js',
    '内容脚本注入顺序：去重 → 文件名 → pdf-lib → 图片转换 → PDF 装配 → 主逻辑'
  );
  // localStorage / chrome.storage 不得出现在扩展代码中
  for (const [name, src] of [['content.js', content], ['popup.js', popupJs], ['dedupe.js', read('dedupe.js')], ['pdf-image.js', read('pdf-image.js')], ['pdf-doc.js', read('pdf-doc.js')]]) {
    assert.ok(!/chrome\.storage|localStorage|sessionStorage/.test(src), `${name} 不应持久化偏好`);
  }
});

/* ---------- P2：PDF 导出接入契约 ---------- */

test('downloadPdf 生命周期与 downloadZip 同构：busy 先于 await、快照、守卫、统一文件名', () => {
  const pdfFn = content.slice(content.indexOf('async function downloadPdf'), content.indexOf('/* ---------- 浮动面板'));
  // busy 在首个 await 之前同步占住
  const stripped = pdfFn.replace(/^\s*\/\/.*$/gm, '');
  const busyPos = stripped.indexOf('state.busy = true;');
  const firstAwaitPos = stripped.indexOf('await ');
  assert.ok(busyPos > 0, 'downloadPdf 应设置 busy');
  assert.ok(firstAwaitPos > busyPos, 'downloadPdf 必须在首个 await 之前同步占住 busy');
  assert.match(stripped, /if \(state\.busy\) return;/, '应拒绝并发进入');
  assert.match(stripped, /state\.mode = 'pdf';/, 'mode 应为 pdf');
  // 会话守卫（收集后/元数据后/逐页循环/生成前）
  assert.ok((pdfFn.match(/sessionChanged\(exportUrl\)/g) || []).length >= 5, 'downloadPdf 应有多处会话守卫');
  assert.match(pdfFn, /const slides = state\.slides\.slice\(\);/, '必须使用不可变页列表快照');
  assert.match(pdfFn, /buildExportFilename\(\{ course, session, kind: 'pdf' \}\)/, 'PDF 文件名必须经统一 builder 生成');
  assert.match(pdfFn, /避免生成混合课程的 PDF/, '中止文案应与 ZIP 对齐');
  // try/finally 恢复 busy + 补检
  assert.match(pdfFn, /\} finally \{[\s\S]{0,120}?state\.busy = false;[\s\S]{0,120}?setBusy\(false\);[\s\S]{0,160}?maybeRecollectAfterExport\(\);/, 'finally 必须恢复 busy 并补检');
});

test('downloadPdf：去重接入与 ZIP 同语义（原始字节、勾选启用、出处防护）', () => {
  const pdfFn = content.slice(content.indexOf('async function downloadPdf'), content.indexOf('/* ---------- 浮动面板'));
  assert.match(pdfFn, /const dedupeApi = dedupeEnabled \? globalThis\.WQXTDedupe : null;/, '仅在启用时引用去重模块');
  assert.match(pdfFn, /const deduper = dedupeApi \? dedupeApi\.createSlideDeduper\(\) : null;/, '每次导出创建独立去重器');
  assert.match(pdfFn, /const verifiedOriginal = deduper && fromFull && slide\.thumb !== slide\.full;/, '缩略图出处防护必须一致');
  assert.match(pdfFn, /deduper\.consider\(\{ bytes: buffer, mime: blob\.type \}\)/, '去重判定必须使用原始字节（非转换后字节）');
  // 失败页与重复页严格区分
  assert.match(pdfFn, /failedPages\.push\(index \+ 1\);/, '失败应记录原始页序号');
  assert.match(pdfFn, /duplicated \+= 1;/, '重复单独计数');
});

test('downloadPdf：转换失败与嵌入失败均计失败页，不产生空白页', () => {
  const pdfFn = content.slice(content.indexOf('async function downloadPdf'), content.indexOf('/* ---------- 浮动面板'));
  // prepare 失败 → 失败页
  assert.match(pdfFn, /prepared = await imageApi\.prepare\(\{ bytes: buffer, mime: blob\.type \}\);[\s\S]{0,80}\} catch \{[\s\S]{0,120}failedPages\.push\(index \+ 1\);/);
  // 直嵌失败 → 兜底转换；兜底仍失败 → 失败页
  assert.match(pdfFn, /if \(!prepared\.direct\) \{[\s\S]{0,120}failedPages\.push\(index \+ 1\);/, '转换字节再失败不得产生空白页');
  assert.match(pdfFn, /prepared\.convertToPng\(\)/, '应有直嵌失败的运行时兜底');
  // 空文档与模块缺失防护
  assert.match(pdfFn, /PDF 模块未加载/);
  assert.match(pdfFn, /builder\.pageCount/, '生成前必须检查页数（禁止空 PDF）');
});

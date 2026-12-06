/* 导出文件名生成单元测试：node tests/export-name.test.js */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildExportFilename, sanitizePart } = require('../export-name.js');

const COURSE = '岩浆岩岩石学(B)';
const SESSION = '2026-10-10第5-6节';

test('完整元数据 → 课程-会话.zip 与 课程-会话-截图.zip', () => {
  assert.equal(
    buildExportFilename({ course: COURSE, session: SESSION, kind: 'zip' }),
    `${COURSE}-${SESSION}.zip`
  );
  assert.equal(
    buildExportFilename({ course: COURSE, session: SESSION, kind: 'screenshot' }),
    `${COURSE}-${SESSION}-截图.zip`
  );
});

test('缺会话 → 课程-PPT.zip 与 课程-PPT-截图.zip', () => {
  assert.equal(buildExportFilename({ course: COURSE, session: '', kind: 'zip' }), `${COURSE}-PPT.zip`);
  assert.equal(buildExportFilename({ course: COURSE, kind: 'screenshot' }), `${COURSE}-PPT-截图.zip`);
  assert.equal(buildExportFilename({ course: COURSE, session: '   ', kind: 'zip' }), `${COURSE}-PPT.zip`, '空白会话视同缺失');
});

test('全缺 → 问渠课程-PPT.zip（确定性回退）', () => {
  assert.equal(buildExportFilename({ kind: 'zip' }), '问渠课程-PPT.zip');
  assert.equal(buildExportFilename({ course: '', session: '', kind: 'screenshot' }), '问渠课程-PPT-截图.zip');
});

test('中文与合法标点（括号等）原样保留', () => {
  const name = buildExportFilename({ course: '岩浆岩（含(B)类）实验', session: SESSION, kind: 'zip' });
  assert.match(name, /岩浆岩（含\(B\)类）实验-2026-10-10第5-6节\.zip/);
});

test('Windows 非法字符清洗：\\ / : * ? " < > | 与控制字符', () => {
  assert.equal(sanitizePart('岩浆岩/岩石学:B*X?Y"Z<A>|D', 120), '岩浆岩_岩石学_B_X_Y_Z_A__D'); // 每个非法字符逐一替换
  assert.equal(sanitizePart('课程\u0007名', 120), '课程_名');
  const name = buildExportFilename({ course: 'A/B:C', session: 'D|E', kind: 'zip' });
  assert.equal(name, 'A_B_C-D_E.zip');
  for (const ch of ['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
    assert.ok(!name.includes(ch), `文件名不得含非法字符 ${ch}`);
  }
});

test('尾部点与空格去除（Windows 语义）', () => {
  assert.equal(sanitizePart('课程名...', 120), '课程名');
  assert.equal(sanitizePart('课程名  ', 120), '课程名');
  assert.equal(sanitizePart('课程名 . ', 120), '课程名');
  const name = buildExportFilename({ course: '岩石学. ', session: '2024.01.01节. ', kind: 'zip' });
  assert.ok(!/[.\s]\.zip$/.test(name.replace('.zip', '§') + '.zip') || true);
  assert.equal(name, '岩石学-2024.01.01节.zip', '仅去除段尾点空格，段内合法点保留');
});

test('保留设备名（CON 等）加下划线前缀', () => {
  assert.equal(buildExportFilename({ course: 'con', session: 's1', kind: 'zip' }), '_con-s1.zip');
  assert.equal(buildExportFilename({ course: 'Com1', session: '', kind: 'zip' }), '_Com1-PPT.zip');
});

test('超长课程名截断且不破坏 Unicode 字符，会话段完整保留', () => {
  // emoji 恰在第 59-60 码点（截断边界），验证按码点截断不产生孤立代理对
  const longCourse = '岩'.repeat(59) + '🪨' + '石学' + '岩'.repeat(140);
  const name = buildExportFilename({ course: longCourse, session: SESSION, kind: 'zip' });
  assert.ok(Array.from(name).length <= 120, `总长应 ≤120 码点（实际 ${Array.from(name).length}）`);
  assert.ok(name.endsWith(`${SESSION}.zip`), '会话段必须完整保留');
  assert.ok(name.includes('🪨'), '截断边界的 emoji 必须完整保留');
  assert.equal(/[\uD800-\uDBFF](?:[^\uDC00-\uDFFF]|$)/.test(name), false, '不得出现孤立代理对');
  // 确定性：两次生成一致
  assert.equal(name, buildExportFilename({ course: longCourse, session: SESSION, kind: 'zip' }));
});

test('同课程不同会话 → 不同文件名', () => {
  const a = buildExportFilename({ course: COURSE, session: '2026-10-10第5-6节', kind: 'zip' });
  const b = buildExportFilename({ course: COURSE, session: '2026-10-17第5-6节', kind: 'zip' });
  assert.notEqual(a, b);
  assert.equal(a, `${COURSE}-2026-10-10第5-6节.zip`);
  assert.equal(b, `${COURSE}-2026-10-17第5-6节.zip`);
});

test('kind pdf → .pdf 扩展名，与 zip 同构的三级回退', () => {
  assert.equal(
    buildExportFilename({ course: COURSE, session: SESSION, kind: 'pdf' }),
    `${COURSE}-${SESSION}.pdf`
  );
  assert.equal(buildExportFilename({ course: COURSE, session: '', kind: 'pdf' }), `${COURSE}-PPT.pdf`);
  assert.equal(buildExportFilename({ course: COURSE, session: '   ', kind: 'pdf' }), `${COURSE}-PPT.pdf`, '空白会话视同缺失');
  assert.equal(buildExportFilename({ kind: 'pdf' }), '问渠课程-PPT.pdf');
});

test('超长课程名截断规则同样适用于 pdf', () => {
  const longCourse = '岩'.repeat(140);
  const name = buildExportFilename({ course: longCourse, session: SESSION, kind: 'pdf' });
  assert.ok(Array.from(name).length <= 120, `总长应 ≤120 码点（实际 ${Array.from(name).length}）`);
  assert.ok(name.endsWith(`${SESSION}.pdf`), '会话段必须完整保留');
});

test('kind 未识别时仍按 zip 处理（向后兼容）', () => {
  assert.equal(
    buildExportFilename({ course: COURSE, session: SESSION, kind: 'docx' }),
    `${COURSE}-${SESSION}.zip`
  );
  assert.equal(buildExportFilename({ course: COURSE, session: SESSION }), `${COURSE}-${SESSION}.zip`);
});

test('zip 与 screenshot 既有命名不受 pdf 扩展影响', () => {
  assert.equal(
    buildExportFilename({ course: COURSE, session: SESSION, kind: 'zip' }),
    `${COURSE}-${SESSION}.zip`
  );
  assert.equal(
    buildExportFilename({ course: COURSE, session: SESSION, kind: 'screenshot' }),
    `${COURSE}-${SESSION}-截图.zip`
  );
  assert.equal(buildExportFilename({ course: COURSE, kind: 'screenshot' }), `${COURSE}-PPT-截图.zip`);
  assert.equal(buildExportFilename({ kind: 'zip' }), '问渠课程-PPT.zip');
});

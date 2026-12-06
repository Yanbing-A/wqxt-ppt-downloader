/* 浏览器 harness 驱动：node tests/browser/run.js
 * 启动本机静态服务器（仅监听 127.0.0.1）→ 动态生成合成夹具 → 无头 Edge/Chrome
 * 经 CDP（DevTools 协议）导航到 harness 页，轮询至测试完成后取回结果。
 * 全部夹具为程序合成；零第三方依赖（CDP over WebSocket 为内置 http/net 手写实现）。 */
'use strict';

const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { buildPng, buildApng, solidRgba, withRect, textChunk } = require('../helpers/png.js');
const { buildGif } = require('../helpers/gif.js');
const { buildBmp } = require('../helpers/bmp.js');

const ROOT = path.join(__dirname, '..', '..');

/* ---------- 合成夹具（与 Node 测试同一套构造器，全部为程序合成） ---------- */

const BLUE = [200, 60, 20, 255];
const PX = solidRgba(8, 8, BLUE);
const FIXTURES = {
  '/fixtures/static-rgba.png': () => buildPng({ width: 8, height: 8, rgba: PX }),
  '/fixtures/static-rgb.png': () => buildPng({ width: 8, height: 8, rgba: PX, colorType: 2 }),
  '/fixtures/one-pixel-off.png': () => buildPng({ width: 8, height: 8, rgba: withRect(PX, 8, 3, 3, 1, 1, [0, 0, 0, 255]) }),
  '/fixtures/translucent-a.png': () => buildPng({ width: 8, height: 8, rgba: solidRgba(8, 8, [255, 0, 0, 128]) }),
  '/fixtures/translucent-b.png': () => buildPng({
    width: 8, height: 8, rgba: solidRgba(8, 8, [255, 0, 0, 128]), text: 'other-encoder'
  }),
  '/fixtures/apng.png': () => buildApng({
    width: 8, height: 8,
    frames: [PX, withRect(PX, 8, 0, 0, 4, 4, [0, 0, 0, 255])],
    preChunks: [textChunk('pad'.repeat(400))] // 顺带覆盖 acTL 位于 1024 字节之外的场景
  }),
  '/fixtures/malformed.png': () => Buffer.from('definitely not an image at all'),
  '/fixtures/static.gif': () => buildGif({ width: 96, height: 96 }),
  '/fixtures/static.bmp': () => buildBmp({ width: 80, height: 60 })
};

const FIXTURE_MIME = {
  '/fixtures/static.gif': 'image/gif',
  '/fixtures/static.bmp': 'image/bmp'
};

const STATIC_MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (FIXTURES[urlPath]) {
    res.writeHead(200, { 'Content-Type': FIXTURE_MIME[urlPath] || 'image/png' });
    res.end(FIXTURES[urlPath]());
    return;
  }
  const filePath = path.normalize(path.join(ROOT, urlPath === '/' ? '/tests/browser/harness.html' : urlPath));
  if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': STATIC_MIME[path.extname(filePath)] || 'application/octet-stream' });
  res.end(fs.readFileSync(filePath));
});

function findBrowser() {
  return [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ].find((p) => fs.existsSync(p)) || null;
}

/* ---------- 极简 WebSocket 客户端（CDP 需要；RFC6455 常用子集） ---------- */

class MiniWebSocket {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.handlers = [];
    this.onmessage = null;
    socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    socket.on('error', () => { /* 断开由 close 处理 */ });
  }

  drain() {
    for (;;) {
      const buf = this.buffer;
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      let payload = buf.subarray(off + maskLen, off + maskLen + len);
      if (masked) {
        const key = buf.subarray(off, off + 4);
        const un = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i += 1) un[i] = payload[i] ^ key[i & 3];
        payload = un;
      }
      this.buffer = buf.subarray(off + maskLen + len);
      if (opcode === 0x8) { this.socket.destroy(); return; } // close
      if (opcode === 0x9) { this.sendRaw(0xa, payload); continue; } // ping → pong
      if (opcode === 0x1 || opcode === 0x2 || (opcode === 0x0 && fin)) {
        if (this.onmessage) this.onmessage(payload.toString('utf8'));
      }
    }
  }

  sendRaw(opcode, payload) {
    const mask = crypto.randomBytes(4);
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  send(obj) { this.sendRaw(0x1, Buffer.from(JSON.stringify(obj), 'utf8')); }
}

function connectWebSocket(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13'
      }
    });
    req.on('upgrade', (res, socket) => {
      const expect = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      if (res.headers['sec-websocket-accept'] !== expect) {
        reject(new Error('WebSocket 握手校验失败'));
        return;
      }
      resolve(new MiniWebSocket(socket));
    });
    req.on('error', reject);
    req.end();
  });
}

function waitFor(ws, predicate, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待超时')), timeoutMs);
    ws.onmessage = (text) => {
      const msg = JSON.parse(text);
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.onmessage = null;
        resolve(msg);
      }
    };
  });
}

// 终止浏览器进程树（Windows 下 Edge/Chrome 会派生子进程）
function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      proc.kill('SIGKILL');
    }
  } catch { /* 尽力清理 */ }
}

/* ---------- 主流程 ---------- */

(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const browserPath = findBrowser();
  if (!browserPath) {
    console.error('PENDING: 未找到 Edge/Chrome，浏览器验证标记为待人工执行');
    server.close();
    process.exitCode = 2;
    return;
  }

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'wqxt-harness-'));
  const browser = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    `--user-data-dir=${profile}`,
    '--remote-debugging-port=0',
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let exitCode = 0;
  try {
    // 从 stderr 抓取 DevTools 调试端口
    const wsEndpoint = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error('未捕获到 DevTools 调试端口')), 30000);
      browser.stderr.on('data', (d) => {
        stderr += d.toString();
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
    });

    // browser 级 WebSocket → 连接页面级 target
    const debugPort = new URL(wsEndpoint).port;

    const list = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: debugPort, path: '/json/list' }, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => resolve(JSON.parse(body)));
      }).on('error', reject);
    });
    const page = list.find((t) => t.type === 'page');
    if (!page) throw new Error('没有可用的页面 target');

    const ws = await connectWebSocket(page.webSocketDebuggerUrl);
    let msgId = 0;
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const id = (msgId += 1);
      const timer = setTimeout(() => reject(new Error(`CDP 调用超时: ${method}`)), 30000);
      const handler = (text) => {
        const msg = JSON.parse(text);
        if (msg.id === id) {
          clearTimeout(timer);
          ws.onmessage = null;
          if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
        }
      };
      ws.onmessage = handler;
      ws.send({ id, method, params });
    });

    await call('Page.enable');
    const harnessUrl = `http://127.0.0.1:${port}/tests/browser/harness.html`;
    console.log(`使用浏览器: ${browserPath}`);
    console.log(`harness 地址: ${harnessUrl}`);
    await call('Page.navigate', { url: harnessUrl });

    // 轮询至 harness 结束
    const deadline = Date.now() + 60000;
    let title = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      const r = await call('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
      title = r.result.value || '';
      if (title === 'HARNESS-FINISHED' || title === 'HARNESS-CRASHED') break;
    }

    const r = await call('Runtime.evaluate', {
      expression: 'document.getElementById("results").textContent', returnByValue: true
    });
    const lines = String(r.result.value || '').split('\n').filter(Boolean);

    if (!lines.length) {
      console.error('未能取到任何结果（页面加载失败或 harness 崩溃）');
      exitCode = 1;
    } else {
      const passed = lines.filter((l) => l.startsWith('WQXT-BROWSER-TEST PASS'));
      const failed = lines.filter((l) => l.startsWith('WQXT-BROWSER-TEST FAIL'));
      for (const line of lines) console.log(line);
      console.log(`\n浏览器验证：${passed.length} 项通过，${failed.length} 项失败`);
      exitCode = failed.length || title !== 'HARNESS-FINISHED' ? 1 : 0;
    }
  } catch (error) {
    console.error('驱动失败:', error && error.message || error);
    exitCode = 1;
  } finally {
    // 无论成败：终止浏览器（含子进程）、关闭服务器、删除临时 profile
    killTree(browser);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
    server.close();
  }
  process.exitCode = exitCode;
})().catch((error) => {
  console.error('驱动失败:', error && error.message || error);
  process.exitCode = 1;
});

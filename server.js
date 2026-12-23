/**
 * 本地书签服务（只用 Node 内置模块，Node 18+）：
 *   - 静态托管 index.html 与 assets/，并向页面注入 window.__BM_TITLE_API__
 *   - GET /api/title?url=...  由服务端抓取网页标题，绕过浏览器跨域与站点反爬
 *
 * 启动：node server.js  （或 npm start），默认 http://localhost:8000
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns');
const net = require('node:net');

const ROOT = __dirname;
const ASSETS_DIR = path.join(ROOT, 'assets');
const INDEX_FILE = path.join(ROOT, 'index.html');

const TITLE_BUDGET = 8000; // 服务端总预算（前端总预算 10 秒，给回退留出余量）
const PER_ATTEMPT_TIMEOUT = 3000; // 单个 UA 单次请求上限
const MAX_HTML_BYTES = 512 * 1024; // 最多读取 512KB，避免超大页面拖满预算
const MAX_REDIRECTS = 4;
const TITLE_MAX_LEN = 140;

// 站点反爬时普通浏览器 UA 可能只拿到 JS 挑战页；按顺序换 UA 再试。
// 抖音首页只有 Baiduspider / Googlebot 这类爬虫 UA 才输出含 <title> 的 SSR 页面。
const USER_AGENTS = [
  {
    name: 'chrome',
    value:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  },
  {
    name: 'baiduspider',
    value: 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)'
  },
  {
    name: 'googlebot',
    value: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'
  }
];

/* ================= 标题提取与校验 ================= */

const BAD_TITLE_PATTERNS = [
  /^(?:error\s*)?(?:4\d{2}|5\d{2})(?:\b|$)/i,
  /^error(?:\s*[|:\-–—].*)?$/i,
  /^(?:bad gateway|gateway time-?out|service (?:temporarily )?unavailable|internal server error|not found|forbidden|access denied|too many requests|connection timed out|web server is down|origin dns error|page not found|rate limit(?:ed)?|request failed|blocked|unauthorized|method not allowed)\b/i,
  /^(?:attention required|just a moment|checking your browser|please wait|please stand by|access to this page has been denied|this site can.?t be reached|hmm\.? we can.?t reach this page|site not found|no such app)\b/i,
  /\|\s*cloudflare\s*$/i,
  /\b(?:cloudflare ray id|cf-error-details|error code[: ]+5\d\d)\b/i,
  /\b(?:allorigins|codetabs|cors\.lol|microlink|thingproxy|corsproxy|cors-anywhere|yacdn)\b/i,
  /\b(?:522|520|521|524)\s*:?\s*connection timed out\b/i,
  /^(?:出错了|页面不存在|找不到页面|访问受限|请求失败|服务不可用|网关超时|拒绝访问|无法访问)/,
  /^(?:该页面不存在|你访问的页面不存在)/
];

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  times: '×',
  divide: '÷'
};

function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, function (m, code) {
    if (code[0] === '#') {
      const hex = code[1] === 'x' || code[1] === 'X';
      const n = hex ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      if (!isFinite(n) || n <= 0 || n > 0x10ffff) return m;
      try {
        return String.fromCodePoint(n);
      } catch (e) {
        return m;
      }
    }
    const key = code.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, key) ? NAMED_ENTITIES[key] : m;
  });
}

function cleanTitle(raw) {
  if (raw === null || raw === undefined) return '';
  return String(raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TITLE_MAX_LEN);
}

function hostOf(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.hostname.replace(/^www\./i, '').replace(/^\[|\]$/g, '').toLowerCase();
  } catch (e) {
    return '';
  }
}

function isUsableTitle(rawTitle, rawUrl) {
  const t = cleanTitle(rawTitle);
  if (!t) return false;
  if (!/[\u4e00-\u9fffA-Za-z0-9\u3040-\u30ff\uac00-\ud7af]/.test(t)) return false;
  for (const re of BAD_TITLE_PATTERNS) {
    if (re.test(t)) return false;
  }
  if (rawUrl) {
    const host = hostOf(rawUrl);
    if (host) {
      const key = t
        .toLowerCase()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
        .replace(/[?#].*$/, '')
        .replace(/\/+$/, '')
        .replace(/:\d+$/, '')
        .replace(/^www\./, '');
      if (key === host) return false;
    }
  }
  return true;
}

/** 收集候选标题：<title> → og:title → <h1>（保持优先级） */
function titleCandidates(html) {
  const out = [];
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (title && title[1]) out.push(title[1]);

  const metas = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of metas) {
    if (!/(?:property|name)\s*=\s*["']?og:title["']?/i.test(tag)) continue;
    const c = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
    if (c) out.push(c[1] || c[2] || c[3] || '');
  }

  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  if (h1 && h1[1]) out.push(h1[1].replace(/<[^>]*>/g, ' '));
  return out;
}

/** 从 HTML 中提取第一个可用标题；失败返回 null */
function extractTitle(html, rawUrl) {
  if (!html) return null;
  const list = titleCandidates(String(html));
  for (const raw of list) {
    const t = cleanTitle(decodeEntities(raw));
    if (isUsableTitle(t, rawUrl)) return t;
  }
  return null;
}

/* ================= 内网地址拦截（防 SSRF） ================= */

function stripBrackets(host) {
  return String(host || '').replace(/^\[|\]$/g, '');
}

function isPrivateIp(ip) {
  const addr = stripBrackets(ip).split('%')[0].toLowerCase();
  if (net.isIPv4(addr)) {
    const parts = addr.split('.').map(Number);
    const a = parts[0];
    const b = parts[1];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
    if (a === 169 && b === 254) return true; // link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
    if (a === 198 && b === 51 && parts[2] === 100) return true;
    if (a === 203 && b === 0 && parts[2] === 113) return true;
    if (a >= 224) return true; // 组播 / 保留
    return false;
  }
  if (net.isIPv6(addr)) {
    if (addr === '::' || addr === '::1') return true;
    if (addr.startsWith('::ffff:')) {
      const v4 = addr.slice(7);
      if (net.isIPv4(v4)) return isPrivateIp(v4);
      const hex = v4.split(':');
      if (hex.length === 2) {
        const hi = parseInt(hex[0], 16);
        const lo = parseInt(hex[1], 16);
        if (!isNaN(hi) && !isNaN(lo)) {
          return isPrivateIp([(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.'));
        }
      }
      return true;
    }
    if (/^fe[89ab][0-9a-f]?:/.test(addr)) return true; // fe80::/10
    if (/^f[cd][0-9a-f]{0,2}:/.test(addr)) return true; // fc00::/7
    if (/^ff[0-9a-f]{0,2}:/.test(addr)) return true; // 组播
    if (addr.startsWith('2001:db8:')) return true; // 文档地址
    return false;
  }
  return false;
}

function isBlockedHost(host) {
  const h = stripBrackets(host || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!h) return true;
  if (net.isIP(h)) return isPrivateIp(h);
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa') || h.endsWith('.lan')) return true;
  // 十进制 / 十六进制等非常规 IP 写法（URL 解析器有时会归一化成 IP，这里兜底）
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true;
  return false;
}

function safeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * 校验目标地址：只允许 http/https，且默认拒绝本机 / 内网地址。
 * 返回解析后的 URL；不合法时抛出 err.code 为 EINVALID / EBLOCKED 的错误。
 */
async function assertAllowedUrl(rawUrl, allowPrivateHost) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch (e) {
    throw safeError('EINVALID', '无效的网址');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw safeError('EINVALID', '只支持 http / https 网址');
  }
  u.hash = '';
  if (allowPrivateHost) return u;

  const host = stripBrackets(u.hostname);
  if (isBlockedHost(host)) throw safeError('EBLOCKED', '不允许访问本机或内网地址');
  if (!net.isIP(host)) {
    let addrs;
    try {
      addrs = await dns.promises.lookup(host, { all: true, verbatim: true });
    } catch (e) {
      throw safeError('EBLOCKED', '域名解析失败');
    }
    if (!addrs || !addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
      throw safeError('EBLOCKED', '不允许访问本机或内网地址');
    }
  }
  return u;
}

/* ================= 抓取网页 ================= */

function detectCharset(buf, contentType) {
  const ct = String(contentType || '');
  let m = /charset\s*=\s*["']?([\w-]+)/i.exec(ct);
  if (m) return m[1];
  const head = buf.slice(0, 4096).toString('latin1');
  m = /<meta\b[^>]*charset\s*=\s*["']?\s*([\w-]+)/i.exec(head);
  if (m) return m[1];
  m = /<meta\b[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(head);
  return m ? m[1] : 'utf-8';
}

function decodeHtmlBuffer(buf, contentType) {
  if (!buf || !buf.length) return '';
  let charset = detectCharset(buf, contentType).toLowerCase();
  if (/^(gb2312|gbk|gb_2312-80|x-gbk)$/.test(charset)) charset = 'gb18030';
  try {
    return new TextDecoder(charset).decode(buf);
  } catch (e) {
    try {
      return new TextDecoder('utf-8').decode(buf);
    } catch (e2) {
      return buf.toString('utf8');
    }
  }
}

function cancelBody(res) {
  try {
    if (res && res.body && typeof res.body.cancel === 'function') {
      const p = res.body.cancel();
      if (p && typeof p.catch === 'function') p.catch(function () {});
    }
  } catch (e) {
    /* 忽略 */
  }
}

/**
 * 流式读取 HTML：扫到 </title> / </html> 或读满上限就取消读取。
 * 超时或连接中断时返回已经读到的部分，尽量还能提取出标题。
 */
async function readHtml(res, controller) {
  const headers = res.headers;
  const contentType = headers && typeof headers.get === 'function' ? headers.get('content-type') : '';

  if (!res.body || typeof res.body.getReader !== 'function') {
    if (typeof res.text !== 'function') return '';
    try {
      const text = await res.text();
      return String(text).slice(0, MAX_HTML_BYTES);
    } catch (e) {
      return '';
    }
  }

  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  let scanFrom = 0;
  try {
    while (size < MAX_HTML_BYTES) {
      const step = await reader.read();
      if (step.done) break;
      const value = step.value;
      if (!value || !value.length) continue;
      const chunk =
        typeof value === 'string'
          ? Buffer.from(value, 'utf8')
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      chunks.push(chunk);
      size += chunk.length;
      const all = chunks.length === 1 ? chunk : Buffer.concat(chunks);
      const scanText = all.toString('latin1', Math.max(0, scanFrom - 16));
      scanFrom = all.length;
      if (/<\/title>/i.test(scanText) || /<\/html>/i.test(scanText) || size >= MAX_HTML_BYTES) {
        try {
          await reader.cancel();
        } catch (e) {
          /* 忽略 */
        }
        break;
      }
    }
  } catch (e) {
    // 超时中止 / 连接中断：用已读到的部分继续提取标题
  } finally {
    try {
      if (reader.releaseLock) reader.releaseLock();
    } catch (e) {
      /* 忽略 */
    }
  }
  return decodeHtmlBuffer(Buffer.concat(chunks), contentType);
}

/** 用指定 UA 抓一次（自动跟随重定向，并逐跳校验目标地址） */
async function fetchWithUa(rawUrl, userAgent, timeoutMs, options) {
  const fetchImpl = options.fetchImpl || fetch;
  const allowPrivateHost = !!options.allowPrivateHost;
  const deadline = Date.now() + timeoutMs;
  let current;
  try {
    current = await assertAllowedUrl(rawUrl, allowPrivateHost);
  } catch (e) {
    return '';
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return '';
    const controller = new AbortController();
    const timer = setTimeout(function () {
      try {
        controller.abort();
      } catch (e) {
        /* 忽略 */
      }
    }, Math.max(1, remaining));
    let nextUrl = null;
    try {
      const res = await fetchImpl(current.href, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': userAgent,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'cache-control': 'no-cache',
          pragma: 'no-cache'
        }
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : '';
        cancelBody(res);
        if (location) {
          try {
            const u = new URL(location, current);
            nextUrl = await assertAllowedUrl(u.href, allowPrivateHost);
          } catch (e) {
            return '';
          }
        }
      } else if (res.status < 200 || res.status >= 300) {
        cancelBody(res);
        return '';
      } else {
        const ct =
          res.headers && typeof res.headers.get === 'function'
            ? String(res.headers.get('content-type') || '').toLowerCase()
            : '';
        if (ct && !/html|xml|text\/plain/.test(ct)) {
          cancelBody(res);
          return '';
        }
        return await readHtml(res, controller);
      }
    } catch (e) {
      // 网络错误 / 超时：放弃当前 UA
      return '';
    } finally {
      clearTimeout(timer);
    }
    if (!nextUrl) return '';
    current = nextUrl;
  }
  return '';
}

/**
 * 按 UA 顺序尝试抓取标题，总耗时不超过 budget。
 * @param {string} rawUrl
 * @param {object} [options] { allowPrivateHost, budget, perAttemptTimeout, userAgents, fetchImpl, onAttempt }
 * @returns {Promise<string|null>}
 */
async function resolveTitle(rawUrl, options) {
  const opts = options || {};
  let start;
  try {
    start = await assertAllowedUrl(rawUrl, !!opts.allowPrivateHost);
  } catch (e) {
    return null;
  }

  const budget = Math.max(1, Number(opts.budget) || TITLE_BUDGET);
  const perAttempt = Math.max(1, Math.min(Number(opts.perAttemptTimeout) || PER_ATTEMPT_TIMEOUT, budget));
  const agents = (opts.userAgents || USER_AGENTS).map(function (ua) {
    return typeof ua === 'string' ? { name: 'custom', value: ua } : ua;
  });
  const deadline = Date.now() + budget;
  const target = start.href;

  for (let i = 0; i < agents.length; i++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const timeout = Math.min(perAttempt, remaining);
    const html = await fetchWithUa(target, agents[i].value, timeout, opts);
    const title = extractTitle(html, target);
    if (typeof opts.onAttempt === 'function') opts.onAttempt(agents[i].name, title);
    if (title) return title;
  }
  return null;
}

/* ================= HTTP 服务 ================= */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function sendText(res, status, text) {
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    Expires: '0',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(text);
}

function injectTitleApi(html) {
  const tag = '<script>window.__BM_TITLE_API__="/api/title";</script>';
  const idx = html.indexOf('</head>');
  if (idx === -1) return tag + '\n' + html;
  return html.slice(0, idx) + '  ' + tag + '\n  ' + html.slice(idx);
}

function serveIndex(req, res) {
  fs.readFile(INDEX_FILE, 'utf8', function (err, html) {
    if (err) {
      sendText(res, 500, 'index.html 读取失败');
      return;
    }
    const body = Buffer.from(injectTitleApi(html), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
}

function serveAsset(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch (e) {
    sendText(res, 400, 'Bad Request');
    return;
  }
  const filePath = path.resolve(ROOT, '.' + rel);
  if (!filePath.startsWith(ASSETS_DIR + path.sep)) {
    sendText(res, 404, 'Not Found');
    return;
  }
  fs.stat(filePath, function (err, stat) {
    if (err || !stat.isFile()) {
      sendText(res, 404, 'Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff'
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath)
      .on('error', function () {
        try {
          res.destroy();
        } catch (e) {
          /* 忽略 */
        }
      })
      .pipe(res);
  });
}

async function handleTitleRequest(parsed, res, serverOptions) {
  const raw = parsed.searchParams.get('url');
  if (!raw) {
    sendJson(res, 400, { error: 'missing_url', message: '缺少 url 参数' });
    return;
  }
  let target;
  try {
    target = await assertAllowedUrl(raw, !!serverOptions.allowPrivateHost);
  } catch (e) {
    sendJson(res, e.code === 'EBLOCKED' ? 403 : 400, {
      error: e.code === 'EBLOCKED' ? 'blocked_url' : 'invalid_url',
      message: e.message
    });
    return;
  }

  let title = null;
  try {
    title = await resolveTitle(target.href, {
      allowPrivateHost: !!serverOptions.allowPrivateHost,
      budget: serverOptions.budget,
      perAttemptTimeout: serverOptions.perAttemptTimeout,
      fetchImpl: serverOptions.fetchImpl,
      onAttempt: serverOptions.onAttempt
    });
  } catch (e) {
    title = null;
  }
  if (!title) {
    sendJson(res, 502, { error: 'title_not_found', message: '未能抓取到有效标题' });
    return;
  }
  sendJson(res, 200, { title: title });
}

/**
 * 创建 HTTP 服务（不自动监听，方便测试）。
 * @param {object} [options] { allowPrivateHost, budget, perAttemptTimeout, fetchImpl, onAttempt }
 */
function createServer(options) {
  const opts = options || {};
  return http.createServer(function (req, res) {
    let parsed;
    try {
      parsed = new URL(req.url, 'http://localhost');
    } catch (e) {
      sendText(res, 400, 'Bad Request');
      return;
    }
    const pathname = parsed.pathname;

    if (pathname === '/api/title') {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        sendJson(res, 405, { error: 'method_not_allowed', message: '只支持 GET' });
        return;
      }
      handleTitleRequest(parsed, res, opts);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendText(res, 405, 'Method Not Allowed');
      return;
    }
    if (pathname === '/' || pathname === '/index.html') {
      serveIndex(req, res);
      return;
    }
    if (pathname.startsWith('/assets/')) {
      serveAsset(req, res, pathname);
      return;
    }
    sendText(res, 404, 'Not Found');
  });
}

function start() {
  const port = Number(process.env.PORT) || 8000;
  const host = process.env.HOST || '127.0.0.1';
  const server = createServer();
  server.on('error', function (err) {
    if (err.code === 'EADDRINUSE') {
      console.error('端口 ' + port + ' 已被占用，请关闭占用程序，或用 PORT=8001 node server.js 换端口。');
    } else {
      console.error('服务启动失败：' + err.message);
    }
    process.exit(1);
  });
  server.listen(port, host, function () {
    console.log('书签管理已启动：http://localhost:' + port);
    console.log('本地标题服务：/api/title（仅本机可访问）');
  });
  return server;
}

if (require.main === module) start();

module.exports = {
  USER_AGENTS,
  TITLE_BUDGET,
  cleanTitle,
  decodeEntities,
  extractTitle,
  isUsableTitle,
  isPrivateIp,
  isBlockedHost,
  assertAllowedUrl,
  resolveTitle,
  createServer,
  start
};

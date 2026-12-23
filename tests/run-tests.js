/**
 * 轻量测试：验证 util（URL 归一化 / 去重 key）与 parser（Netscape 解析 / 导出往返）。
 * 运行：node tests/run-tests.js
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const S = require(path.join(root, 'server.js'));
const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
const win = dom.window;

// 把三个前端脚本塞进 jsdom 上下文执行（它们都是挂 window 的 IIFE）
['util.js', 'store.js', 'parser.js'].forEach(function (f) {
  const code = fs.readFileSync(path.join(root, 'assets', 'js', f), 'utf8');
  vm.runInContext(code, dom.getInternalVMContext());
});

const U = win.BMUtil;
const P = win.BMParser;

let pass = 0;
let fail = 0;
function eq(actual, expected, name) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    pass++;
    console.log('  ✓ ' + name);
  } else {
    fail++;
    console.log('  ✗ ' + name + '\n      期望: ' + e + '\n      实际: ' + a);
  }
}
function ok(cond, name) {
  eq(!!cond, true, name);
}
function group(name, fn) {
  console.log('\n' + name);
  fn();
}
const asyncGroups = [];
function groupAsync(name, fn) {
  asyncGroups.push({ name, fn });
}

/* ---------------- util ---------------- */

group('URL 补全', function () {
  eq(U.normalizeInputUrl('example.com'), 'https://example.com', '裸域名补 https');
  eq(U.normalizeInputUrl('https://a.com/x?a=1'), 'https://a.com/x?a=1', '完整 URL 原样返回');
  eq(U.normalizeInputUrl('https:// example.com '), 'https://example.com', '协议后的空格被清除');
  eq(U.normalizeInputUrl('//cdn.example.com/a.js'), 'https://cdn.example.com/a.js', '协议相对地址');
  eq(U.normalizeInputUrl('localhost:3000'), 'https://localhost:3000', '带端口');
  eq(U.normalizeInputUrl('随便一段话'), null, '非链接返回 null');
});

group('URL 归一化（去重依据）', function () {
  eq(U.dedupeKey('https://a.com/x'), U.dedupeKey('http://www.a.com/x/'), '协议/www/末尾斜杠视为同一条');
  eq(U.dedupeKey('https://a.com/x?utm_source=nl'), U.dedupeKey('https://a.com/x'), 'utm 参数被忽略');
  eq(U.dedupeKey('https://a.com/x#top'), U.dedupeKey('https://a.com/x'), '锚点被忽略');
  eq(U.dedupeKey('https://a.com/x?b=2&a=1'), U.dedupeKey('https://a.com/x?a=1&b=2'), '参数顺序不影响');
  ok(U.dedupeKey('https://a.com/x') !== U.dedupeKey('https://a.com/y'), '不同路径不算重复');
  ok(U.dedupeKey('https://a.com/x') !== U.dedupeKey('https://b.com/x'), '不同域名不算重复');
});

group('域名与标题兜底', function () {
  eq(U.hostOf('https://www.github.com/foo/bar'), 'github.com', '去 www');
  eq(U.hostOf('https://blog.example.com:8443/a'), 'blog.example.com', '去端口');
  eq(U.titleFromUrl('https://example.com/2024/01/my-post.html'), 'example.com / my post', '从路径生成标题');
  eq(U.titleFromUrl('https://example.com/'), 'example.com', '根路径只用域名');
});

group('抓标题用的精简 URL', function () {
  eq(
    U.titleFetchUrl('https://a.com/p?utm_source=x&spm=y#frag'),
    'https://a.com/p',
    '去掉 query 与 hash'
  );
  eq(U.titleFetchUrl('https://a.com/p?x=1'), 'https://a.com/p', '只去掉 query');
  eq(U.titleFetchUrl('https://a.com/p#top'), 'https://a.com/p', '只去掉 hash');
  eq(U.titleFetchUrl('https://a.com'), 'https://a.com', '没有路径时保持原样');
  eq(U.titleFetchUrl('example.com/x?q=1'), 'https://example.com/x', '裸域名先补协议再精简');
  eq(U.titleFetchUrl('不是链接'), '', '无法识别返回空串');
});

group('标题有效性校验', function () {
  eq(U.normalizeTitle('抖音-记录美好生活', 'https://www.douyin.com/'), '抖音-记录美好生活', '保留真实标题');
  eq(U.normalizeTitle('  Hello   World  ', 'https://example.com/'), 'Hello World', '折叠多余空白');
  eq(U.normalizeTitle('www.douyin.com', 'https://www.douyin.com/'), null, '标题只是域名时判无效');
  eq(U.normalizeTitle('douyin.com', 'https://www.douyin.com/'), null, '不带 www 的域名同样无效');
  eq(U.normalizeTitle('https://www.douyin.com/', 'https://www.douyin.com/'), null, '标题是完整网址时判无效');
  eq(U.normalizeTitle('Attention Required! | Cloudflare', 'https://a.com/'), null, 'Cloudflare 拦截页无效');
  eq(U.normalizeTitle('Just a moment...', 'https://a.com/'), null, 'Cloudflare 挑战页无效');
  eq(U.normalizeTitle('502 Bad Gateway', 'https://a.com/'), null, '502 错误页无效');
  eq(U.normalizeTitle('522: Connection timed out', 'https://a.com/'), null, '522 错误页无效');
  eq(U.normalizeTitle('allorigins.win | 522: Connection timed out', 'https://a.com/'), null, '代理报错页无效');
  eq(U.normalizeTitle('404 Not Found', 'https://a.com/'), null, '404 页面无效');
  eq(U.normalizeTitle('Error Handling in JavaScript', 'https://a.com/'), 'Error Handling in JavaScript', '正常文章标题不被误杀');
  eq(U.normalizeTitle('抖音 douyin.com', 'https://www.douyin.com/'), '抖音 douyin.com', '含域名的正常标题保留');
  eq(U.normalizeTitle('...', 'https://a.com/'), null, '纯符号无效');
  eq(U.normalizeTitle('', 'https://a.com/'), null, '空标题无效');
});


/* ---------------- 本地标题服务 ---------------- */

group('标题服务：HTML 提取与非法地址拦截', function () {
  eq(
    S.extractTitle('<html><head><title>抖音-记录美好生活</title></head></html>', 'https://www.douyin.com/'),
    '抖音-记录美好生活',
    '提取 <title>'
  );
  eq(
    S.extractTitle('<html><head><title>www.douyin.com</title></head></html>', 'https://www.douyin.com/'),
    null,
    '标题只是域名时丢弃'
  );
  eq(
    S.extractTitle(
      '<html><head><title>www.douyin.com</title><meta property="og:title" content="抖音-记录美好生活"></head></html>',
      'https://www.douyin.com/'
    ),
    '抖音-记录美好生活',
    '<title> 无效时继续尝试 og:title'
  );
  eq(
    S.extractTitle('<meta content="A &amp; B" property="og:title">', 'https://a.com/'),
    'A & B',
    'og:title 属性顺序不限且会解码实体'
  );
  eq(
    S.extractTitle('<html><body><h1>Hello <b>World</b></h1></body></html>', 'https://a.com/'),
    'Hello World',
    '没有 title / og:title 时回退 <h1>'
  );
  eq(
    S.extractTitle('<title>&#x6296;&#38899; &amp; &#31505;</title>', 'https://a.com/'),
    '抖音 & 笑',
    '数字实体与命名实体都能解码'
  );
  eq(
    S.extractTitle('<title>Attention Required! | Cloudflare</title>', 'https://a.com/'),
    null,
    'Cloudflare 拦截页标题判无效'
  );
  eq(S.isUsableTitle('www.douyin.com', 'https://www.douyin.com/'), false, '域名标题无效');
  eq(S.isUsableTitle('抖音-记录美好生活', 'https://www.douyin.com/'), true, '真实标题有效');

  eq(S.isPrivateIp('127.0.0.1'), true, '拦截 127.0.0.1');
  eq(S.isPrivateIp('10.1.2.3'), true, '拦截 10/8');
  eq(S.isPrivateIp('172.20.0.1'), true, '拦截 172.16/12');
  eq(S.isPrivateIp('192.168.1.1'), true, '拦截 192.168/16');
  eq(S.isPrivateIp('169.254.169.254'), true, '拦截云元数据地址');
  eq(S.isPrivateIp('::1'), true, '拦截 IPv6 回环');
  eq(S.isPrivateIp('::ffff:127.0.0.1'), true, '拦截 IPv4 映射的 IPv6');
  eq(S.isPrivateIp('8.8.8.8'), false, '公网 IPv4 放行');
  eq(S.isPrivateIp('2606:4700:4700::1111'), false, '公网 IPv6 放行');
  eq(S.isBlockedHost('localhost'), true, '拦截 localhost');
  eq(S.isBlockedHost('foo.local'), true, '拦截 .local');
  eq(S.isBlockedHost('www.douyin.com'), false, '公网域名放行');
});

/* ---------------- parser ---------------- */

const sample = fs.readFileSync(path.join(root, 'samples', 'bookmarks-example.html'), 'utf8');

group('Netscape 书签文件解析', function () {
  const res = P.parseNetscape(sample);
  eq(res.bookmarks.length, 10, '解析出 10 条书签（place: 内置项被跳过）');
  eq(res.skipped, 1, '跳过 1 条无效记录');

  const byTitle = {};
  res.bookmarks.forEach(function (b) {
    byTitle[b.title] = b;
  });

  eq(byTitle['MDN Web Docs'].folder, '', '顶层书签栏被剥离，folder 为空');
  eq(byTitle['Vue 3 源码仓库'].folder, '技术', '二级目录');
  eq(byTitle['Vite 指南'].folder, '技术/前端', '三级嵌套目录');
  eq(byTitle['Figma 社区'].folder, '设计', '同级第二个目录');
  eq(byTitle['Hacker News'].folder, '', '"其他书签"根容器被剥离');

  eq(byTitle['MDN Web Docs'].addedAt, 1600000100 * 1000, 'add_date 秒转毫秒');
  eq(byTitle['MDN Web Docs'].icon, 'data:image/png;base64,iVBOR', 'ICON 属性被保留');

  // 关键：重复遍历会导致条目翻倍，这里确认每条只出现一次
  const urls = res.bookmarks.map(function (b) {
    return b.url;
  });
  const unique = urls.filter(function (u, i) {
    return urls.indexOf(u) === i;
  });
  eq(unique.length, 10, '没有重复解析（子 DL 未被二次遍历）');

  // utm 版本应与原链接判定为重复
  const mdnKey = U.dedupeKey(byTitle['MDN Web Docs'].url);
  const dupKey = U.dedupeKey(byTitle['MDN（重复，带 utm 参数）'].url);
  eq(dupKey, mdnKey, '带 utm 的链接与原链接去重 key 一致');

  ok(res.folders.indexOf('技术/前端') > -1, '收集到嵌套目录路径');
});

group('导出 HTML 后再解析（往返一致性）', function () {
  const res = P.parseNetscape(sample);
  const exported = P.exportNetscape(res.bookmarks);
  const again = P.parseNetscape(exported);

  const norm = function (list) {
    return list
      .map(function (b) {
        return b.url + '|' + b.title + '|' + b.folder;
      })
      .sort();
  };
  eq(norm(again.bookmarks), norm(res.bookmarks), '往返后 URL / 标题 / 目录完全一致');
});

group('批量文本提取链接', function () {
  const text = [
    '看下这个 https://example.com/a?utm_source=wx 还有这个',
    'foo.com/b',
    '另外 www.bar.com/c 也不错',
    'https://example.com/a  重复的行应该被去掉'
  ].join('\n');
  const urls = P.extractUrls(text);
  eq(urls.length, 3, '从混合文本里提取到 3 个不重复链接');
  eq(urls[0], 'https://example.com/a?utm_source=wx', '保留原始 URL');
  ok(urls.indexOf('https://foo.com/b') > -1, '裸域名被补全协议');
  ok(urls.indexOf('https://www.bar.com/c') > -1, 'www 开头的地址被识别');
});

group('导出格式', function () {
  const res = P.parseNetscape(sample);
  const csv = P.exportCsv(res.bookmarks);
  ok(csv.charCodeAt(0) === 0xfeff, 'CSV 带 UTF-8 BOM（Excel 不乱码）');
  eq(csv.split('\r\n').length, res.bookmarks.length + 1, 'CSV 行数 = 数据行 + 表头');

  const json = JSON.parse(P.exportBackupJson(res.bookmarks));
  eq(json.count, res.bookmarks.length, 'JSON 备份记录数量正确');
  eq(P.parseBackupJson(JSON.stringify(json)).length, res.bookmarks.length, 'JSON 备份可被重新读回');
});

/* ---------------- 异步：本地服务实测 ---------------- */

function listen(server) {
  return new Promise(function (resolve) {
    server.listen(0, '127.0.0.1', function () {
      resolve(server.address().port);
    });
  });
}
function closeServer(server) {
  return new Promise(function (resolve) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(function () {
      resolve();
    });
  });
}

groupAsync('标题服务：非法地址校验', async function () {
  let code1 = '';
  try {
    await S.assertAllowedUrl('http://127.0.0.1:8000/', false);
  } catch (e) {
    code1 = e.code;
  }
  eq(code1, 'EBLOCKED', '默认拒绝本机地址（防 SSRF）');

  let code2 = '';
  try {
    await S.assertAllowedUrl('file:///C:/Windows/win.ini', false);
  } catch (e) {
    code2 = e.code;
  }
  eq(code2, 'EINVALID', '只允许 http / https');

  const okUrl = await S.assertAllowedUrl('http://8.8.8.8/', false);
  eq(okUrl.hostname, '8.8.8.8', '公网 IP 地址通过校验（无需 DNS）');
});

groupAsync('标题服务：UA 回退、无效标题过滤、流式取消与超时预算', async function () {
  const seenUas = [];
  const stub = http.createServer(function (req, res) {
    const ua = String(req.headers['user-agent'] || '');
    seenUas.push(ua);
    const isSpider = /Baiduspider/i.test(ua);
    if (req.url === '/stream') {
      // 模拟大页面：吐出 </title> 后挂住不结束，服务端应立刻取消读取
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.write('<!doctype html><html><head><title>流式读取的标题</title></head><body>');
      return;
    }
    if (req.url === '/stall') {
      return; // 永不响应
    }
    if (isSpider) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      if (req.url === '/bad') {
        res.end('<html><head><title>第二 UA 的标题</title></head></html>');
      } else {
        res.end('<html><head><title>抖音-记录美好生活</title></head></html>');
      }
      return;
    }
    // 普通 Chrome UA：模拟抖音，只返回无 <title> 的 JS 挑战页
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (req.url === '/bad') {
      res.end('<html><head><title>127.0.0.1</title></head><body></body></html>');
    } else {
      res.end('<html><head><meta charset="UTF-8" /></head><body></body><script>challenge()</script></html>');
    }
  });
  const port = await listen(stub);
  const base = 'http://127.0.0.1:' + port;

  try {
    const attempts = [];
    const title = await S.resolveTitle(base + '/', {
      allowPrivateHost: true,
      budget: 5000,
      perAttemptTimeout: 1500,
      onAttempt: function (name, t) {
        attempts.push(name + ':' + (t || '-'));
      }
    });
    eq(title, '抖音-记录美好生活', 'Chrome 拿不到标题时回退 Baiduspider，取到抖音真实标题');
    eq(attempts, ['chrome:-', 'baiduspider:抖音-记录美好生活'], 'UA 尝试顺序正确');
    ok(/Chrome/.test(seenUas[0]) && /Baiduspider/.test(seenUas[1]), '请求头按顺序切换 UA');

    const badAttempts = [];
    const title2 = await S.resolveTitle(base + '/bad', {
      allowPrivateHost: true,
      budget: 5000,
      perAttemptTimeout: 1500,
      onAttempt: function (name, t) {
        badAttempts.push(name + ':' + (t || '-'));
      }
    });
    eq(title2, '第二 UA 的标题', '第一个 UA 返回域名标题时被判无效并继续回退');
    eq(badAttempts, ['chrome:-', 'baiduspider:第二 UA 的标题'], '无效标题被过滤后使用后续 UA 的结果');

    const streamStart = Date.now();
    const streamTitle = await S.resolveTitle(base + '/stream', {
      allowPrivateHost: true,
      budget: 5000,
      perAttemptTimeout: 3000
    });
    const streamElapsed = Date.now() - streamStart;
    eq(streamTitle, '流式读取的标题', '读到 </title> 就返回');
    ok(streamElapsed < 1500, '命中 </title> 后取消读取，不等页面结束', '耗时 ' + streamElapsed + 'ms');

    const stallStart = Date.now();
    const stallTitle = await S.resolveTitle(base + '/stall', {
      allowPrivateHost: true,
      budget: 400,
      perAttemptTimeout: 150,
      userAgents: ['ua-one', 'ua-two', 'ua-three', 'ua-four']
    });
    const stallElapsed = Date.now() - stallStart;
    eq(stallTitle, null, '目标站完全不响应时返回 null');
    ok(stallElapsed < 1500, '总耗时受 budget 限制，不会无限等待', '耗时 ' + stallElapsed + 'ms');
  } finally {
    await closeServer(stub);
  }
});

groupAsync('标题服务：HTTP 接口与静态托管', async function () {
  const stub = http.createServer(function (req, res) {
    const ua = String(req.headers['user-agent'] || '');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (/Baiduspider/i.test(ua)) {
      res.end('<html><head><title>抖音-记录美好生活</title></head></html>');
    } else {
      res.end('<html><head></head><body></body><script>challenge()</script></html>');
    }
  });
  const stubPort = await listen(stub);
  const target = 'http://127.0.0.1:' + stubPort + '/';

  const api = S.createServer({ allowPrivateHost: true, budget: 4000, perAttemptTimeout: 1500 });
  const apiPort = await listen(api);
  const apiBase = 'http://127.0.0.1:' + apiPort;

  const blockedServer = S.createServer();
  const blockedPort = await listen(blockedServer);
  const blockedBase = 'http://127.0.0.1:' + blockedPort;

  try {
    const r1 = await fetch(apiBase + '/api/title?url=' + encodeURIComponent(target));
    const j1 = await r1.json();
    eq(r1.status, 200, 'GET /api/title 返回 200');
    eq(j1.title, '抖音-记录美好生活', '接口返回网页真实标题');
    ok(/no-store/.test(r1.headers.get('cache-control') || ''), '接口响应禁止缓存（no-store）');

    const r2 = await fetch(apiBase + '/api/title?url=' + encodeURIComponent('file:///C:/Windows/win.ini'));
    eq(r2.status, 400, '非法协议返回 400');

    const r3 = await fetch(apiBase + '/api/title');
    eq(r3.status, 400, '缺少 url 参数返回 400');

    const r4 = await fetch(blockedBase + '/api/title?url=' + encodeURIComponent(target));
    const j4 = await r4.json();
    eq(r4.status, 403, '默认配置拒绝抓取本机 / 内网地址');
    eq(j4.error, 'blocked_url', '返回 blocked_url 错误码');

    const r5 = await fetch(apiBase + '/api/title?url=' + encodeURIComponent(target), { method: 'POST' });
    eq(r5.status, 405, '非 GET 请求返回 405');

    const page = await (await fetch(apiBase + '/')).text();
    ok(page.indexOf('window.__BM_TITLE_API__="/api/title"') > -1, '首页注入了本地标题服务地址');
    ok(page.indexOf('</head>') > page.indexOf('window.__BM_TITLE_API__'), '注入脚本位于 </head> 之前');

    const js = await fetch(apiBase + '/assets/js/util.js');
    eq(js.status, 200, '静态资源 /assets/js/util.js 可访问');
    ok(/javascript/.test(js.headers.get('content-type') || ''), 'JS 文件 Content-Type 正确');

    const r6 = await fetch(apiBase + '/assets/%2e%2e/server.js');
    eq(r6.status, 404, '禁止路径穿越读取 assets 之外的文件');

    const r7 = await fetch(apiBase + '/server.js');
    eq(r7.status, 404, '只托管首页与 assets 目录');

    const head = await fetch(apiBase + '/assets/css/styles.css', { method: 'HEAD' });
    eq(head.status, 200, '静态资源支持 HEAD');
  } finally {
    await closeServer(api);
    await closeServer(blockedServer);
    await closeServer(stub);
  }
});

(async function finish() {
  for (const g of asyncGroups) {
    console.log('\n' + g.name);
    await g.fn();
  }
  console.log('\n' + '-'.repeat(46));
  console.log(fail === 0 ? `全部通过：${pass} 项` : `通过 ${pass} 项，失败 ${fail} 项`);
  process.exit(fail === 0 ? 0 : 1);
})().catch(function (e) {
  console.error('\n测试异常：', e);
  process.exit(1);
});

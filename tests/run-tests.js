/**
 * 轻量测试：验证 util（URL 归一化 / 标题校验 / MD5 与远程解析接口签名）、
 * parser（Netscape 解析 / 导出往返）以及「纯前端、无本地服务」约束。
 * 运行：node tests/run-tests.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
const win = dom.window;

// 把前端脚本塞进 jsdom 上下文执行（它们都是挂 window 的 IIFE）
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

/* ---------------- 远程解析接口（gogoing.work 同款） ---------------- */

group('MD5 与 gogoing 接口签名', function () {
  eq(U.md5(''), 'd41d8cd98f00b204e9800998ecf8427e', '空串 MD5');
  eq(U.md5('abc'), '900150983cd24fb0d6963f7d28e17f72', 'abc MD5');
  eq(U.md5('中文'), 'a7bac2239fcdcb3a067903d8077c4a07', 'UTF-8 中文 MD5');
  eq(
    U.gogoingSign('1798006017'),
    '41a8059c1eed8599499e0009a851151b',
    '与 gogoing.work 真实抓包的签名一致'
  );
  eq(
    U.gogoingSign('1798006017'),
    U.md5(U.GOGOING_SECURITY_KEY + '1798006017'),
    'sign = md5(securityKey + 秒级 timestamp)'
  );

  const h = U.gogoingHeaders('1798006017');
  eq(U.GOGOING_API, 'https://service.gogoing.work/api/bookmark/analysis', '远程解析接口地址正确');
  eq(h['content-type'], 'application/json;charset=UTF-8', '请求头 content-type 正确');
  eq(h.timestamp, '1798006017', '请求头带秒级 timestamp');
  eq(h.version, '1.2.20', '请求头 version 与线上一致');
  eq(h.sign, '41a8059c1eed8599499e0009a851151b', '请求头 sign 正确');
});

group('gogoing 响应解析与抖音标题归一化', function () {
  const douyinResp = {
    status: 200,
    error_code: 0,
    type: 'object',
    data: {
      unique: '8d3f600104acca70a9392d7561ade6be',
      title: '【抖音】记录美好生活',
      url: 'https://www.douyin.com/',
      icon: 'https://cdn.gogoing.work/bookmark/www.douyin.com.png',
      desc: '抖音短视频-记录美好生活的视频平台'
    }
  };
  eq(U.titleFromGogoing(douyinResp, 'https://www.douyin.com/'), '抖音-记录美好生活', '抖音接口标题按既定要求归一化');
  eq(
    U.titleFromGogoing({ status: 200, error_code: 0, data: { title: 'GitHub' } }, 'https://github.com/'),
    'GitHub',
    '其他站点标题原样采用'
  );
  eq(
    U.titleFromGogoing({ status: 200, error_code: 0, data: { title: '  Hello   World  ' } }, 'https://a.com/'),
    'Hello World',
    '标题折叠多余空白'
  );
  eq(
    U.titleFromGogoing({ status: 200, error_code: 0, data: { title: 'www.douyin.com' } }, 'https://www.douyin.com/'),
    null,
    '接口返回域名标题时判无效'
  );
  eq(
    U.titleFromGogoing(
      { status: 200, error_code: 0, data: { title: 'Attention Required! | Cloudflare' } },
      'https://a.com/'
    ),
    null,
    '接口返回拦截页标题时判无效'
  );
  eq(U.titleFromGogoing({ status: 401, error_code: 401, data: false }, 'https://a.com/'), null, '错误响应返回 null');
  eq(U.titleFromGogoing({ status: 200, error_code: 13, data: { title: 'x' } }, 'https://a.com/'), null, 'error_code 非 0 返回 null');
  eq(U.titleFromGogoing({ status: 200, error_code: 0, data: {} }, 'https://a.com/'), null, '缺少标题返回 null');
  eq(U.titleFromGogoing(null, 'https://a.com/'), null, '空响应返回 null');
  eq(U.normalizeKnownTitle('【抖音】记录美好生活', 'https://www.douyin.com/'), '抖音-记录美好生活', '抖音标题归一化');
  eq(U.normalizeKnownTitle('【抖音】记录美好生活', 'https://example.com/'), '【抖音】记录美好生活', '非抖音域名不做替换');
});

/* ---------------- 图标（favicon） ---------------- */

group('图标地址解析与候选源', function () {
  const icon = 'https://cdn.gogoing.work/bookmark/www.douyin.com.png';
  eq(U.normalizeIconUrl(icon), icon, '接受 https 图标地址');
  eq(U.normalizeIconUrl('  http://a.com/i.png  '), 'http://a.com/i.png', '接受 http 图标地址并去空白');
  eq(U.normalizeIconUrl('//a.com/i.png'), 'https://a.com/i.png', '协议相对地址补 https');
  eq(U.normalizeIconUrl('javascript:alert(1)'), '', '拒绝 javascript: 图标地址');
  eq(U.normalizeIconUrl('data:image/png;base64,AAAA'), '', '拒绝 data: 图标（避免撑爆 localStorage）');
  eq(U.normalizeIconUrl(''), '', '空图标返回空串');

  eq(U.iconFromGogoing({ status: 200, error_code: 0, data: { title: 'x', icon: icon } }), icon, '从 gogoing 响应取出 data.icon');
  eq(
    U.iconFromGogoing({ status: 200, error_code: 0, data: { title: 'x', icon: 'javascript:alert(1)' } }),
    '',
    'gogoing 返回非法图标地址时丢弃'
  );
  eq(U.iconFromGogoing({ status: 401, error_code: 401, data: false }), '', '错误响应不取图标');

  eq(
    U.metaFromGogoing({ status: 200, error_code: 0, data: { title: 'GitHub', icon: icon } }, 'https://github.com/'),
    { title: 'GitHub', icon: icon },
    '一次解析出标题和图标'
  );
  eq(
    U.metaFromGogoing({ status: 200, error_code: 0, data: { title: 'www.douyin.com', icon: icon } }, 'https://www.douyin.com/'),
    { title: null, icon: icon },
    '标题无效时仍保留图标'
  );
  eq(
    U.metaFromGogoing({ status: 500, error_code: 500, data: { title: 'x', icon: icon } }, 'https://a.com/'),
    { title: null, icon: '' },
    '错误响应标题和图标都为空'
  );

  eq(
    U.faviconCandidates('https://www.douyin.com/video/1'),
    [
      'https://favicon.yandex.net/favicon/v2/https://douyin.com?size=32',
      'https://favicon.im/douyin.com',
      'https://icon.horse/icon/douyin.com'
    ],
    '图标候选顺序：Yandex → favicon.im → icon.horse，host 去 www'
  );
  eq(U.faviconCandidates('不是链接'), [], '无效网址没有图标候选源');

  eq(win.BMStore.create({ url: 'https://www.douyin.com/', title: '抖音', icon: icon }).icon, icon, 'Store.create 保存 icon 字段');
  eq(
    win.BMStore.create({ url: 'https://a.com/', title: 'A', icon: 'data:image/png;base64,AAAA' }).icon,
    '',
    'Store.create 丢弃 data: 图标'
  );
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

/* ---------------- 纯前端方案（无本地服务） ---------------- */

group('纯前端方案：无本地服务依赖', function () {
  ok(!fs.existsSync(path.join(root, 'server.js')), 'server.js 已删除');
  ok(!fs.existsSync(path.join(root, 'start.bat')), 'start.bat 已删除');

  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'assets', 'js', 'app.js'), 'utf8');
  const util = fs.readFileSync(path.join(root, 'assets', 'js', 'util.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'assets', 'css', 'styles.css'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  ok(
    !/serviceNotice|serviceNoticeText|btnRetryService|start\.bat/.test(html),
    'index.html 不再包含本地服务提示条 / 重试按钮 / start.bat 提示'
  );
  ok(!/service-notice/.test(css), 'styles.css 不再包含本地服务提示条样式');
  ok(
    !/\/api\/title|\/api\/health|__BM_TITLE_API__|127\.0\.0\.1:8000|start\.bat|node server\.js/.test(app),
    'app.js 不再引用本地标题服务 / 健康检查 / 8000 端口'
  );
  ok(/service\.gogoing\.work\/api\/bookmark\/analysis/.test(app) || /GOGOING_API/.test(app), 'app.js 通过 gogoing 远程解析接口获取标题');
  ok(/POST/.test(app) && /gogoingHeaders/.test(app), 'app.js 以带签名的 POST 请求调用远程解析接口');
  ok(
    /favicon\.yandex\.net/.test(util) && /favicon\.im/.test(util),
    'favicon 优先使用更快的 Yandex / favicon.im 图标源，icon.horse 仅兜底'
  );
  ok(!/caches\.open|bm-favicons|bm-fav-meta/.test(util + app), '不再用 fetch + Cache API 中转缓存 favicon');
  ok(!pkg.scripts || !pkg.scripts.start, 'package.json 不再提供启动本地服务的脚本');
  ok(!pkg.dependencies || !Object.keys(pkg.dependencies).length, '运行时仍然零依赖');
});

console.log('\n' + '-'.repeat(46));
console.log(fail === 0 ? `全部通过：${pass} 项` : `通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);

/**
 * 轻量测试：验证 util（URL 归一化 / 去重 key）与 parser（Netscape 解析 / 导出往返）。
 * 运行：node tests/run-tests.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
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

console.log('\n' + '-'.repeat(46));
console.log(fail === 0 ? `全部通过：${pass} 项` : `通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);

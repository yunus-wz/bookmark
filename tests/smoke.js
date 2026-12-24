/**
 * 冒烟测试：在 jsdom 里真实加载 index.html 并模拟用户操作。
 * 覆盖：初始化、示例数据、搜索、文件夹筛选、去重、文件夹增删改名、
 * 拖拽移动、剪贴板（Ctrl+C/V）、文件夹整棵复制、全选删除、导入、导出。
 * 运行：node tests/smoke.js
 */
const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const root = path.join(__dirname, '..');
const errors = [];

const vc = new VirtualConsole();
vc.on('jsdomError', function (e) {
  errors.push('jsdomError: ' + (e && e.message));
});
vc.on('error', function (msg) {
  errors.push('console.error: ' + msg);
});

let pass = 0;
let fail = 0;
function check(cond, name, extra) {
  if (cond) {
    pass++;
    console.log('  ✓ ' + name);
  } else {
    fail++;
    console.log('  ✗ ' + name + (extra ? '  → ' + extra : ''));
  }
}
const sleep = function (ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
};
async function until(fn, ms) {
  const deadline = Date.now() + (ms || 8000);
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(50);
  }
  return false;
}

(async function main() {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const dom = new JSDOM(html, {
    url: 'http://127.0.0.1:8321/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: vc
  });
  const win = dom.window;
  const doc = win.document;
  win.addEventListener('error', function (e) {
    errors.push('window.onerror: ' + (e.message || e));
  });
  if (!win.URL.createObjectURL) {
    win.URL.createObjectURL = function () {
      return 'blob:stub';
    };
    win.URL.revokeObjectURL = function () {};
  }
  win.confirm = function () {
    return true;
  };
  win.alert = function () {};

  ['util.js', 'store.js', 'parser.js', 'app.js'].forEach(function (f) {
    const s = doc.createElement('script');
    s.textContent = fs.readFileSync(path.join(root, 'assets', 'js', f), 'utf8');
    doc.body.appendChild(s);
  });

  await sleep(300);

  const $ = function (id) {
    return doc.getElementById(id);
  };
  const q = function (sel) {
    return doc.querySelectorAll(sel);
  };

  // 工具：合成拖拽事件与快捷键
  function makeDT() {
    return {
      _d: {},
      setData(k, v) {
        this._d[k] = String(v);
      },
      getData(k) {
        return this._d[k];
      },
      setDragImage() {},
      effectAllowed: '',
      dropEffect: ''
    };
  }
  function fire(el, type, opts) {
    const e = new win.Event(type, { bubbles: true, cancelable: true });
    e.dataTransfer = makeDT();
    if (opts) Object.assign(e, opts);
    el.dispatchEvent(e);
    return e;
  }
  function hotkey(key) {
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: key, ctrlKey: true, bubbles: true, cancelable: true }));
  }
  function treeRowByName(name) {
    return (
      Array.prototype.find.call(q('#folderTree .tree-row'), function (el) {
        return el.querySelector('.tree-name').textContent === name;
      }) || null
    );
  }
  function itemByTitle(t) {
    return (
      Array.prototype.find.call(q('#grid .item'), function (el) {
        return el.textContent.indexOf(t) > -1;
      }) || null
    );
  }
  // 按网址定位卡片（标题会被后台刷新，按标题找会失效）
  function itemByUrl(u) {
    return (
      Array.prototype.find.call(q('#grid .item[data-type="bookmark"]'), function (el) {
        var a = el.querySelector('a[data-act="visit"]');
        return a && a.getAttribute('data-url') === u;
      }) || null
    );
  }
  // 按标题精确选中某条书签的勾选框（不依赖列表顺序，避免“拖入文件夹后 order 变 0”导致错位）
  function selectByTitle(t) {
    var item = Array.prototype.find.call(q('#grid .item'), function (el) {
      var a = el.querySelector('.item-title');
      return a && a.textContent.trim() === t;
    });
    if (!item) return false;
    var cb = item.querySelector('input[data-act="select"]');
    cb.click();
    return true;
  }
  // 在中间区按名点击文件夹卡片（进入该子文件夹）
  function folderCardByName(name) {
    return (
      Array.prototype.find.call(q('#grid .item.folder-item'), function (el) {
        var a = el.querySelector('.item-title');
        return a && a.textContent.trim() === name;
      }) || null
    );
  }
  function lsMarks() {
    return JSON.parse(win.localStorage.getItem('bookmark-manager:v1') || '[]');
  }
  function lsFolders() {
    return JSON.parse(win.localStorage.getItem('bookmark-manager:folders:v1') || '[]');
  }
  function promptAnswer(v) {
    $('promptInput').value = v;
    $('btnPromptOk').click();
  }

  console.log('\n初始化');
  check(errors.length === 0, '加载过程无 JS 报错', errors.join(' | '));
  check($('emptyState').style.display === 'block', '空库时显示引导页');
  check(q('#viewList .side-item').length === 2, '视图精简为 2 个（全部书签 / 重复项）');
  check(q('link[rel="icon"]').length === 1, '页面已声明 favicon');
  check(q('#tagCloud, #maskStats, #maskTags, #btnManageTags').length === 0, '标签 / 统计相关 DOM 已移除');
  check(q('#bulkbar #bulkCopy, #bulkbar #bulkCut').length === 2, '批量条提供复制 / 剪切');
  check(q('#selectAll').length === 1, '工具栏有全选框');

  console.log('\n载入示例数据');
  doc.querySelector('[data-act="demo"]').click();
  await sleep(300);
  check(q('#grid .item[data-type="bookmark"]').length === 4, '根视图只渲染 4 条未归类书签（不展开文件夹）', '实际 ' + q('#grid .item[data-type="bookmark"]').length);
  check(q('#folderTree .tree-row').length === 4, '顶层文件夹 4 个（技术/设计/阅读/工具）', '实际 ' + q('#folderTree .tree-row').length);

  console.log('\n搜索');
  $('searchInput').value = 'vue';
  $('searchInput').dispatchEvent(new win.Event('input'));
  await sleep(400);
  check(q('#grid .item[data-type="bookmark"]').length === 1, '搜索 "vue" 命中 1 条');
  check(q('#grid mark').length > 0, '关键词高亮');
  $('searchClear').click();
  await sleep(300);

  console.log('\n文件夹筛选与展开（只显示直接归属，不展开子文件夹）');
  treeRowByName('技术').click();
  await sleep(250);
  // 「技术」直接归属 2 条（web.dev / CSS Grid），子文件夹「前端」下的书签不再列出
  check(q('#grid .item[data-type="bookmark"]').length === 2, '「技术」下只显示 2 条直接书签', '实际 ' + q('#grid .item[data-type="bookmark"]').length);
  check(q('#grid .item.folder-item').length === 1, '「技术」下显示 1 个直接子文件夹（前端）', '实际 ' + q('#grid .item.folder-item').length);
  doc.querySelector('[data-view="all"]').click();
  await sleep(250);
  check(q('#grid .item[data-type="bookmark"]').length === 4, '「全部书签」清除文件夹筛选后回到根视图（4 条未归类）');

  console.log('\n新建 / 重命名文件夹');
  $('btnAddFolder').click();
  await sleep(120);
  promptAnswer('测试目录');
  await sleep(250);
  check(treeRowByName('测试目录') !== null, '顶层出现「测试目录」');
  treeRowByName('测试目录').querySelector('[data-op="rename"]').click();
  await sleep(120);
  promptAnswer('暂存区');
  await sleep(250);
  check(treeRowByName('暂存区') !== null && treeRowByName('测试目录') === null, '重命名为「暂存区」');

  console.log('\n拖拽：书签 → 文件夹');
  const dragItem = itemByTitle('Hacker News');
  check(dragItem !== null, '找到待拖拽的根层书签');
  const targetRow = treeRowByName('暂存区');
  // jsdom 无布局，手动给一个可计算三分区的高度（clientY=50 → 中间 → 移入）
  targetRow.getBoundingClientRect = function () {
    return { top: 0, height: 100, bottom: 100, left: 0, right: 100, width: 100 };
  };
  fire(dragItem, 'dragstart');
  fire(targetRow, 'dragover', { clientY: 50 });
  check(targetRow.classList.contains('drop-into'), 'dragover 出现移入指示');
  fire(targetRow, 'drop', { clientY: 50 });
  await sleep(300);
  check(
    lsMarks().filter(function (b) {
      return b.title === 'Hacker News';
    })[0].folder === '暂存区',
    '书签被拖入「暂存区」'
  );

  console.log('\n拖拽：文件夹移入另一文件夹');
  const stashRow = treeRowByName('暂存区');
  stashRow.getBoundingClientRect = function () {
    return { top: 0, height: 100, bottom: 100, left: 0, right: 100, width: 100 };
  };
  fire(treeRowByName('阅读'), 'dragstart');
  fire(stashRow, 'dragover', { clientY: 50 });
  fire(stashRow, 'drop', { clientY: 50 });
  await sleep(300);
  const movedFolder = lsFolders().find(function (f) {
    return f.name === '阅读';
  });
  const parentName = (lsFolders().find(function (f) {
    return f.id === movedFolder.parentId;
  }) || {}).name;
  check(parentName === '暂存区', '「阅读」成为「暂存区」的子文件夹', '实际 parent=' + parentName);
  // 拖回顶层：拖到「工具」的上沿分区（before）
  const toolRow = treeRowByName('工具');
  toolRow.getBoundingClientRect = function () {
    return { top: 0, height: 100, bottom: 100, left: 0, right: 100, width: 100 };
  };
  fire(treeRowByName('阅读'), 'dragstart');
  fire(toolRow, 'dragover', { clientY: 5 });
  check(toolRow.classList.contains('drop-before'), 'dragover 上沿出现“排到前面”指示');
  fire(toolRow, 'drop', { clientY: 5 });
  await sleep(300);
  const reading2 = lsFolders().find(function (f) {
    return f.name === '阅读';
  });
  check((reading2.parentId || '') === '', '「阅读」通过 before 分区移回顶层', '实际 parent=' + reading2.parentId);

  console.log('\n剪贴板：书签复制粘贴');
  $('bulkClear').click(); // 拖拽过程中可能残留单条选中
  await sleep(150);
  // MDN / Vue 位于「技术/前端」子文件夹；根视图只显示未归类书签，
  // 需先进入该子文件夹才能看到并选中这两条书签
  treeRowByName('技术').click();
  await sleep(200);
  var feCard = folderCardByName('前端');
  check(feCard !== null, '在「技术」下看到「前端」文件夹卡片');
  feCard.click();
  await sleep(250);
  const selA = selectByTitle('MDN JavaScript 文档');
  const selB = selectByTitle('Vue 3 源码仓库');
  check(selA && selB, '按标题选中 2 条（MDN / Vue）');
  await sleep(200);
  check($('bulkbar').classList.contains('show') && $('bulkCount').textContent === '2', '选中 2 条');
  hotkey('c');
  await sleep(150);
  // 粘贴到「工具」文件夹：进入工具视图后再粘贴
  treeRowByName('工具').click();
  await sleep(200);
  hotkey('v');
  await sleep(350);
  const toolCount = lsMarks().filter(function (b) {
    return (lsFolders().find(function (f) {
      return f.id === b.folderId;
    }) || {}).name === '工具';
  }).length;
  check(toolCount === 7, '粘贴后「工具」共 7 条（5+2）', '实际 ' + toolCount);
  check(lsMarks().length === 27, '复制不移动，总数 27', '实际 ' + lsMarks().length);

  console.log('\n剪贴板：文件夹整棵复制（含子文件夹）');
  treeRowByName('技术').click();
  await sleep(200);
  $('bulkClear').click();
  await sleep(150);
  hotkey('c'); // 无书签选中 → 复制当前选中的文件夹（技术，含子文件夹 前端）
  await sleep(150);
  treeRowByName('设计').click();
  await sleep(200);
  hotkey('v');
  await sleep(350);
  // 6（demo + 暂存区）+2（技术-copy + 前端-copy）= 8
  check(lsFolders().length === 8, '文件夹实体 6+2=8', '实际 ' + lsFolders().length);
  const designId = (lsFolders().find(function (f) {
    return f.name === '设计';
  }) || {}).id;
  const techCopy = lsFolders().find(function (f) {
    return f.name === '技术' && f.parentId === designId;
  });
  check(!!techCopy, '「设计」下出现复制出的「技术」');
  const frontendCopy = lsFolders().find(function (f) {
    return f.parentId === (techCopy && techCopy.id);
  });
  check(!!frontendCopy, '复制出的技术含子文件夹「前端」');
  // 技术(2) + 前端(7) = 9 条书签应被一并复制
  const copiedBookmarkCount = lsMarks().filter(function (b) {
    return b.folderId === (techCopy && techCopy.id) || b.folderId === (frontendCopy && frontendCopy.id);
  }).length;
  check(copiedBookmarkCount === 9, '文件夹里的书签被一起复制（复制出 9 条：技术 2 + 前端 7）', '实际 ' + copiedBookmarkCount);

  console.log('\n删除文件夹（级联）');
  const copiedRow = doc.querySelector('#folderTree .tree-row[data-id="' + (techCopy && techCopy.id) + '"]');
  check(copiedRow !== null, '「设计」下出现复制出的「技术」行');
  copiedRow.querySelector('[data-op="del"]').click();
  await sleep(300);
  check(
    lsFolders().filter(function (f) {
      return f.name === '技术';
    }).length === 1,
    '删除后仅剩 1 个「技术」（原顶层）'
  );
  check(
    lsFolders().filter(function (f) {
      return f.parentId === designId && f.name === '技术';
    }).length === 0,
    '「设计」下的复制体已删除'
  );
  check(lsFolders().length === 6, '文件夹回到 6 个');
  check(lsMarks().length === 27, '级联删除了复制出的 9 条书签（回到 27）', '实际 ' + lsMarks().length);

  console.log('\n全选 + 批量删除');
  // 切回全部视图并清掉文件夹筛选
  doc.querySelector('[data-view="all"]').click();
  await sleep(200);
  $('selectAll').click();
  await sleep(200);
  // 根视图只渲染当前可见项（未归类书签 + 顶层文件夹卡片），全选应选中这些可见项
  const expectedSelectAll = q('#grid .item').length;
  check(
    $('bulkCount').textContent === String(expectedSelectAll),
    '全选选中当前列表可见全部（书签 + 文件夹卡片）',
    '实际 ' + $('bulkCount').textContent + ' 期望 ' + expectedSelectAll
  );
  $('bulkDelete').click();
  await sleep(500);
  check(lsMarks().length === 0 && q('#grid .item').length === 0, '批量删除后清空');
  check(lsFolders().length === 0, '批量删除同时清掉文件夹');

  console.log('\n导入浏览器书签文件');
  // 先清空现有数据，保证导入测试从空库开始（走「设置 → 清空全部数据」）
  $('btnMore').click();
  await sleep(150);
  var setItem = Array.prototype.find.call(q('#moreMenu div'), function (d) {
    return d.getAttribute('data-k') === 'settings';
  });
  check(!!setItem, '更多菜单含「设置」入口');
  setItem.click();
  await sleep(250);
  var clearBtn = $('settingsBody').querySelector('[data-s="clear"]');
  check(!!clearBtn, '设置面板含「清空全部数据」');
  clearBtn.click();
  await sleep(350);
  check(lsMarks().length === 0 && lsFolders().length === 0, '清空后库为空（书签与文件夹）');
  $('btnImport').click();
  await sleep(150);
  const sampleHtml = fs.readFileSync(path.join(root, 'samples', 'bookmarks-example.html'), 'utf8');
  const input = $('fileInput');
  const file = new win.File([sampleHtml], 'bookmarks-example.html', { type: 'text/html' });
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new win.Event('change'));
  await sleep(400);
  check(/10 条书签/.test($('previewBox').innerHTML), '预览解析到 10 条');
  $('btnDoImport').click();
  await sleep(500);
  check(lsMarks().length === 9, '导入 9 条（同批 utm 重复被跳过，根视图仅渲染未归类项）', '实际 ' + lsMarks().length);
  check(
    q('#folderTree .tree-row').length === 2,
    '顶层目录 2 个（技术 / 设计）',
    '实际 ' + q('#folderTree .tree-row').length
  );

  console.log('\n重复导入保护');
  Object.defineProperty(input, 'files', { value: [new win.File([sampleHtml], 'b.html', { type: 'text/html' })], configurable: true });
  input.dispatchEvent(new win.Event('change'));
  await sleep(400);
  $('btnDoImport').click();
  await sleep(400);
  check(lsMarks().length === 9, '重复导入全部被跳过（总数仍为 9）', '实际 ' + lsMarks().length);

  console.log('\n导出与持久化');
  const P = win.BMParser;
  const U = win.BMUtil;
  check(P.parseNetscape(P.exportNetscape(lsMarks())).bookmarks.length === 9, '导出 HTML 后可原样解析回来');
  check(P.exportCsv(lsMarks()).split('\r\n').length === 10, 'CSV 行数 = 9 + 表头');

  console.log('\n批量粘贴导入');
  $('btnImport').click();
  await sleep(120);
  $('tabImportBulk').click();
  await sleep(120);
  $('bulkText').value = '看下这个 https://example.com/a?utm_source=wx\nfoo.com/b\n再看 www.bar.com/c';
  $('btnParseBulk').click();
  await sleep(300);
  $('btnDoImport').click();
  await sleep(400);
  check(lsMarks().length === 12, '批量导入后共 12 条（根视图仅渲染未归类项）', '实际 ' + lsMarks().length);

  console.log('\n批量粘贴：预览不联网，导入后后台补标题');
  const titleFetchLog = [];
  win.fetch = function (u, opts) {
    titleFetchLog.push({ url: String(u), opts: opts || {} });
    return new Promise(function (resolve) {
      setTimeout(function () {
        resolve({
          ok: true,
          status: 200,
          text: function () {
            return Promise.resolve(JSON.stringify({ status: 200, error_code: 0, data: { title: '后台抓到的标题' } }));
          }
        });
      }, 300);
    });
  };
  const beforePreview = titleFetchLog.length;
  await sleep(900); // 等上一轮导入的后台补标题任务收尾，避免误记
  const previewBase = titleFetchLog.length;
  $('btnImport').click();
  await sleep(120);
  $('tabImportBulk').click();
  await sleep(120);
  $('bulkText').value = 'https://bg1.example.com/p\nhttps://bg2.example.com/q';
  $('btnParseBulk').click();
  await sleep(250);
  check(
    titleFetchLog.length === previewBase,
    '预览阶段不联网抓标题（导入不被打断）',
    '这一步新增 ' + (titleFetchLog.length - previewBase) + ' 次请求'
  );
  check($('btnDoImport').disabled === false, '解析完立刻就能导入，不等抓标题');
  check(
    /2 条暂无标题，导入后会后台自动补全/.test($('importProgress').textContent),
    '预览提示哪些条目会后台补标题',
    $('importProgress').textContent
  );
  check(/bg1\.example\.com/.test($('previewBox').innerHTML), '预览里先用域名兜底标题占位');
  $('btnDoImport').click();
  await sleep(300);
  const importedNow = lsMarks().filter(function (b) {
    return /bg[12]\.example\.com/.test(b.url);
  });
  check(importedNow.length === 2, '导入瞬间就落库 2 条', '实际 ' + importedNow.length);
  check(
    importedNow.every(function (b) {
      return b.title === U.titleFromUrl(b.url);
    }),
    '导入瞬间用的是域名兜底标题',
    importedNow.map(function (b) { return b.title; }).join(' | ')
  );
  const bgImported = await until(function () {
    const list = lsMarks().filter(function (b) {
      return /bg[12]\.example\.com/.test(b.url);
    });
    return list.length === 2 && list.every(function (b) { return b.title === '后台抓到的标题'; });
  }, 15000);
  check(bgImported, '导入后后台把兜底标题换成网页真实标题');
  const bgGogoCalls = titleFetchLog.slice(previewBase).filter(function (c) {
    return c.url.indexOf('https://service.gogoing.work/api/bookmark/analysis') === 0;
  });
  check(bgGogoCalls.length > 0, '抓标题优先走 gogoing 远程解析接口', titleFetchLog.slice(previewBase, previewBase + 4).map(function (c) { return c.url; }).join(' | '));
  check(
    bgGogoCalls.length > 0 &&
      bgGogoCalls[0].opts.method === 'POST' &&
      JSON.parse(bgGogoCalls[0].opts.body).url === 'https://bg1.example.com/p',
    '后台抓取以 POST 发送 { url: 目标网址 }',
    bgGogoCalls[0] ? bgGogoCalls[0].opts.body : ''
  );
  const bgHeaders = (bgGogoCalls[0] && bgGogoCalls[0].opts.headers) || {};
  check(
    /^\d{10}$/.test(String(bgHeaders.timestamp)) &&
      bgHeaders.version === '1.2.20' &&
      bgHeaders.sign === U.md5('D8PtfV1Lx1B3m9Yf2HdXjRIiMGIfOXik' + bgHeaders.timestamp) &&
      bgHeaders['content-type'] === 'application/json;charset=UTF-8',
    '请求头带 timestamp / version / sign（签名正确）与 content-type',
    JSON.stringify(bgHeaders)
  );
  check(
    bgGogoCalls.length > 0 &&
      /[?&]_=\d+/.test(bgGogoCalls[0].url) &&
      bgGogoCalls[0].opts.cache === 'no-store',
    '后台抓取同样带防缓存参数与 no-store'
  );

  console.log('\n手动添加：先落库域名兜底，标题后台补');
  check(q('#btnFetchTitle').length === 0, '添加弹窗已移除「⟳ 抓标题」按钮');
  let addFetch = 0;
  // 故意慢 400ms：这样才能观察「先落库、后补标题」两个阶段确实分开
  win.fetch = function (u, opts) {
    if (String(u).indexOf('https://service.gogoing.work/api/bookmark/analysis') === 0) addFetch++;
    return new Promise(function (resolve) {
      setTimeout(function () {
        resolve({
          ok: true,
          status: 200,
          text: function () {
            return Promise.resolve(
              JSON.stringify({
                status: 200,
                error_code: 0,
                data: { title: 'Example 网页真标题', icon: 'https://cdn.gogoing.work/bookmark/example.com.png' }
              })
            );
          }
        });
      }, 400);
    });
  };
  $('btnAdd').click();
  await sleep(150);
  $('editUrl').value = 'https://example.com/deep/page';
  $('editName').value = '';
  $('btnSaveEdit').click();
  await sleep(200);
  const justAdded = lsMarks().find(function (b) {
    return b.url === 'https://example.com/deep/page';
  });
  check(!!justAdded, '保存瞬间就落库，不等抓标题');
  check(
    !!justAdded && justAdded.title === U.titleFromUrl(justAdded.url),
    '落库时用的是域名兜底标题',
    '实际 ' + (justAdded && justAdded.title)
  );
  check($('maskEdit').classList.contains('show') === false, '弹窗立即关闭，不阻塞界面');
  const bgDone = await until(function () {
    const b = lsMarks().find(function (x) {
      return x.url === 'https://example.com/deep/page';
    });
    return b && b.title === 'Example 网页真标题';
  }, 15000);
  check(bgDone, '后台抓到标题后自动更新落库');
  const addedRec = lsMarks().find(function (b) {
    return b.url === 'https://example.com/deep/page';
  });
  check(
    !!addedRec && addedRec.icon === 'https://cdn.gogoing.work/bookmark/example.com.png',
    '拿到标题时同时保存接口返回的 icon 字段',
    '实际 ' + (addedRec && addedRec.icon)
  );
  check(addFetch > 0, '后台确实发起了远程接口抓取', addFetch + ' 次');

  console.log('\n手动添加：抓不到标题时保持域名兜底不变');
  win.fetch = function () {
    return Promise.reject(new Error('offline'));
  };
  $('btnAdd').click();
  await sleep(150);
  $('editUrl').value = 'https://fallback.example.org/some-page';
  $('editName').value = '';
  $('btnSaveEdit').click();
  await sleep(1200);
  const fb = lsMarks().find(function (b) {
    return b.url === 'https://fallback.example.org/some-page';
  });
  check(!!fb && fb.title === U.titleFromUrl(fb.url), '抓不到时保持「域名 / 路径」兜底', '实际 ' + (fb && fb.title));

  console.log('\n手动添加：用户手填的标题不被后台覆盖');
  win.fetch = function () {
    return Promise.resolve({
      ok: true,
      status: 200,
      text: function () {
        return Promise.resolve(JSON.stringify({ status: 200, error_code: 0, data: { title: '不该出现的标题' } }));
      }
    });
  };
  $('btnAdd').click();
  await sleep(150);
  $('editUrl').value = 'https://manual.example.com/x';
  $('editName').value = '我自己写的标题';
  $('btnSaveEdit').click();
  await sleep(1000);
  const manual = lsMarks().find(function (b) {
    return b.url === 'https://manual.example.com/x';
  });
  check(!!manual && manual.title === '我自己写的标题', '手填标题原样保留', '实际 ' + (manual && manual.title));

  console.log('\n访问书签：静默刷新标题，抓不到则保持原样');
  const visitUrl = 'https://bg1.example.com/p';
  let visitFetch = 0;
  win.fetch = function (u) {
    if (String(u).indexOf('https://service.gogoing.work/api/bookmark/analysis') === 0) visitFetch++;
    return new Promise(function (resolve) {
      setTimeout(function () {
        resolve({
          ok: true,
          status: 200,
          text: function () {
            return Promise.resolve(JSON.stringify({ status: 200, error_code: 0, data: { title: '页面改了新标题' } }));
          }
        });
      }, 300);
    });
  };
  const visitItem = itemByUrl(visitUrl);
  check(visitItem !== null, '找到待访问的书签卡片');
  visitItem.querySelector('[data-act="visit"]').click();
  await sleep(200);
  check(visitFetch > 0, '点击书签会触发后台重新抓标题', visitFetch + ' 次');
  const visitUpdated = await until(function () {
    const b = lsMarks().find(function (x) {
      return x.url === visitUrl;
    });
    return b && b.title === '页面改了新标题';
  }, 15000);
  check(visitUpdated, '页面标题变了就跟着更新');
  check(!$('maskEdit').classList.contains('show'), '刷新标题不会弹出编辑框');

  win.fetch = function () {
    return Promise.reject(new Error('offline'));
  };
  itemByUrl(visitUrl).querySelector('[data-act="visit"]').click();
  await sleep(1500);
  const afterFail = lsMarks().find(function (b) {
    return b.url === visitUrl;
  });
  check(
    afterFail && afterFail.title === '页面改了新标题',
    '抓不到标题时保持原来的名字',
    '实际 ' + (afterFail && afterFail.title)
  );

  console.log('\n访问书签：每次都重新读取最新标题（gogoing 远程解析接口）');
  const remoteCalls = [];
  let remoteTitle = '远程接口标题 V1';
  let remoteIcon = 'https://cdn.gogoing.work/bookmark/bg1-v1.png';
  win.fetch = function (u, opts) {
    remoteCalls.push({ url: String(u), opts: opts || {} });
    return Promise.resolve({
      ok: true,
      status: 200,
      text: function () {
        return Promise.resolve(
          JSON.stringify({ status: 200, error_code: 0, data: { title: remoteTitle, icon: remoteIcon } })
        );
      }
    });
  };
  const isGogoCall = function (c) {
    return c.url.indexOf('https://service.gogoing.work/api/bookmark/analysis') === 0;
  };
  itemByUrl(visitUrl).querySelector('[data-act="visit"]').click();
  const firstRemote = await until(function () {
    const b = lsMarks().find(function (x) {
      return x.url === visitUrl;
    });
    return b && b.title === '远程接口标题 V1';
  }, 8000);
  check(firstRemote, '远程解析接口优先：第一次点击取回最新标题');
  const firstGogo = remoteCalls.filter(isGogoCall)[0];
  check(!!firstGogo, '请求发往 https://service.gogoing.work/api/bookmark/analysis', remoteCalls.map(function (x) { return x.url; }).join(' | '));
  check(firstGogo && /[?&]_=\d+/.test(firstGogo.url), '请求带时间戳防缓存');
  check(firstGogo && firstGogo.opts.cache === 'no-store', "fetch 使用 cache: 'no-store'");
  check(firstGogo && firstGogo.opts.method === 'POST', '使用 POST 请求');
  const rh = (firstGogo && firstGogo.opts.headers) || {};
  check(/^\d{10}$/.test(String(rh.timestamp)), '请求头 timestamp 为 10 位秒级时间戳', String(rh.timestamp));
  check(rh.version === '1.2.20', '请求头 version 为 1.2.20', String(rh.version));
  check(
    rh.sign === U.md5('D8PtfV1Lx1B3m9Yf2HdXjRIiMGIfOXik' + rh.timestamp),
    '请求头 sign = md5(securityKey + timestamp)',
    String(rh.sign)
  );
  check(rh['content-type'] === 'application/json;charset=UTF-8', '请求头 content-type 正确');
  check(firstGogo && JSON.parse(firstGogo.opts.body).url === visitUrl, '请求 body 为 { url: 目标网址 }');
  check(
    !remoteCalls.some(function (x) {
      return /microlink|allorigins|codetabs|cors\.lol/.test(x.url);
    }),
    '远程接口成功时不再请求后续兜底代理'
  );

  remoteTitle = '远程接口标题 V2';
  remoteIcon = 'https://cdn.gogoing.work/bookmark/bg1-v2.png';
  const remoteCountBefore = remoteCalls.filter(isGogoCall).length;
  itemByUrl(visitUrl).querySelector('[data-act="visit"]').click();
  const secondRemote = await until(function () {
    const b = lsMarks().find(function (x) {
      return x.url === visitUrl;
    });
    return b && b.title === '远程接口标题 V2';
  }, 8000);
  check(secondRemote, '再次点击同一书签会重新请求并更新为最新标题');
  const recAfterV2 = lsMarks().find(function (x) {
    return x.url === visitUrl;
  });
  check(
    !!recAfterV2 && recAfterV2.icon === 'https://cdn.gogoing.work/bookmark/bg1-v2.png',
    '访问刷新标题时同步更新 icon 字段',
    '实际 ' + (recAfterV2 && recAfterV2.icon)
  );
  const gogoAfter = remoteCalls.filter(isGogoCall);
  check(gogoAfter.length > remoteCountBefore, '每次点击都真的发起新请求（不复用上次结果）');
  check(
    gogoAfter.length > 1 && gogoAfter[gogoAfter.length - 1].url !== gogoAfter[gogoAfter.length - 2].url,
    '连续两次请求的防缓存参数不同'
  );

  console.log('\n访问书签：手填标题永不被覆盖');
  let manualVisitFetch = 0;
  win.fetch = function () {
    manualVisitFetch++;
    return Promise.reject(new Error('should not fetch'));
  };
  const manualItem = itemByUrl('https://manual.example.com/x');
  check(manualItem !== null, '找到手填标题的书签卡片');
  manualItem.querySelector('[data-act="visit"]').click();
  await sleep(400);
  const manualAfterVisit = lsMarks().find(function (b) {
    return b.url === 'https://manual.example.com/x';
  });
  check(manualAfterVisit && manualAfterVisit.title === '我自己写的标题', '访问时手填标题保持不变');
  check(manualVisitFetch === 0, '手填标题的书签不会发起标题抓取', manualVisitFetch + ' 次');

  console.log('\n抖音：gogoing 远程接口直接拿到真实标题并归一化');
  const douyinCallsA = [];
  win.fetch = function (u, opts) {
    douyinCallsA.push({ url: String(u), opts: opts || {} });
    return Promise.resolve({
      ok: true,
      status: 200,
      text: function () {
        return Promise.resolve(
          JSON.stringify({
            status: 200,
            error_code: 0,
            type: 'object',
            data: {
              unique: '8d3f600104acca70a9392d7561ade6be',
              title: '【抖音】记录美好生活',
              url: 'https://www.douyin.com/',
              icon: 'https://cdn.gogoing.work/bookmark/www.douyin.com.png',
              desc: '抖音短视频-记录美好生活的视频平台'
            },
            body: { url: 'https://www.douyin.com/' }
          })
        );
      }
    });
  };
  $('btnAdd').click();
  await sleep(150);
  $('editUrl').value = 'https://www.douyin.com/';
  $('editName').value = '';
  $('btnSaveEdit').click();
  const douyinFixed = await until(function () {
    const b = lsMarks().find(function (x) {
      return x.url === 'https://www.douyin.com/';
    });
    return b && b.title === '抖音-记录美好生活';
  }, 15000);
  check(douyinFixed, '抖音书签拿到真实标题「抖音-记录美好生活」（接口返回「【抖音】记录美好生活」归一化而来）');
  const douyinGogoA = douyinCallsA.filter(isGogoCall);
  check(
    douyinGogoA.length === 1 && douyinGogoA[0].opts.method === 'POST',
    '只调用一次 gogoing 远程解析接口，不触发兜底代理',
    douyinCallsA.map(function (c) { return c.url; }).join(' | ')
  );
  check(
    douyinGogoA.length > 0 && JSON.parse(douyinGogoA[0].opts.body).url === 'https://www.douyin.com/',
    '抖音请求 body 带目标网址'
  );
  check(
    !douyinCallsA.some(function (c) {
      return /microlink|allorigins|codetabs|cors\.lol/.test(c.url);
    }),
    '远程接口成功时不会触发任何兜底代理'
  );

  console.log('\n图标：接口返回的 icon 一并保存，页面图标按 Yandex → favicon.im → icon.horse 降级');
  const douyinRec = lsMarks().find(function (b) {
    return b.url === 'https://www.douyin.com/';
  });
  check(
    !!douyinRec && douyinRec.icon === 'https://cdn.gogoing.work/bookmark/www.douyin.com.png',
    '抓到抖音标题时一并保存接口返回的 icon',
    '实际 ' + (douyinRec && douyinRec.icon)
  );

  // jsdom 没有 IntersectionObserver，observeFavicons 会立即调用 loadFavicon
  const favCard = itemByUrl(visitUrl);
  const favImg = favCard && favCard.querySelector('.favicon img');
  check(!!favImg, '书签卡片渲染图标 <img> 占位');
  check(
    !!favImg && favImg.getAttribute('src') === 'https://favicon.yandex.net/favicon/v2/https://bg1.example.com?size=32',
    '图标优先请求 Yandex 图标源（host 去 www）',
    favImg && favImg.getAttribute('src')
  );
  check(!!favImg && !favImg.classList.contains('show'), '图片加载成功前保持透明，不遮住首字母');
  // 模拟 Yandex 返回 1×1 透明占位图（未收录该站点）→ 切到 favicon.im
  if (favImg) {
    Object.defineProperty(favImg, 'naturalWidth', { configurable: true, value: 1 });
    Object.defineProperty(favImg, 'naturalHeight', { configurable: true, value: 1 });
    favImg.dispatchEvent(new win.Event('load'));
  }
  check(
    !!favImg && favImg.getAttribute('src') === 'https://favicon.im/bg1.example.com',
    'Yandex 返回 1×1 透明占位图时降级到 favicon.im',
    favImg && favImg.getAttribute('src')
  );
  // 模拟 favicon.im 加载失败 → 切到 icon.horse
  if (favImg) favImg.dispatchEvent(new win.Event('error'));
  check(
    !!favImg && favImg.getAttribute('src') === 'https://icon.horse/icon/bg1.example.com',
    'favicon.im 加载失败时降级到 icon.horse',
    favImg && favImg.getAttribute('src')
  );
  // icon.horse 也失败 → 移除 <img>，露出底下的首字母色块
  if (favImg) favImg.dispatchEvent(new win.Event('error'));
  check(!!favCard && !favCard.querySelector('.favicon img'), '全部图标源失败时移除 <img>，保留首字母色块');

  const okCard = itemByUrl('https://www.douyin.com/');
  const okImg = okCard && okCard.querySelector('.favicon img');
  if (okImg) {
    Object.defineProperty(okImg, 'naturalWidth', { configurable: true, value: 32 });
    Object.defineProperty(okImg, 'naturalHeight', { configurable: true, value: 32 });
    okImg.dispatchEvent(new win.Event('load'));
  }
  check(!!okImg && okImg.classList.contains('show'), '图标加载成功后加上 .show 盖住首字母');

  console.log('\n抖音：远程接口无有效标题时过滤并逐级降级');
  const douyinCalls = [];
  win.fetch = function (u) {
    const url = String(u);
    douyinCalls.push(url);
    let body = '';
    if (url.indexOf('service.gogoing.work') > -1) {
      body = JSON.stringify({ status: 200, error_code: 0, data: { title: 'www.douyin.com' } }); // 模拟接口返回无效标题
    } else if (url.indexOf('microlink') > -1) {
      body = JSON.stringify({ status: 'success', data: { title: 'www.douyin.com' } });
    } else if (url.indexOf('allorigins') > -1) {
      body = '<!doctype html><html><head><title>【抖音】记录美好生活</title></head></html>';
    } else {
      body = '<html><head><title>不该用到的兜底代理</title></head></html>';
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      text: function () {
        return Promise.resolve(body);
      }
    });
  };
  $('btnAdd').click();
  await sleep(150);
  $('editUrl').value = 'https://www.douyin.com/video/123';
  $('editName').value = '';
  $('btnSaveEdit').click();
  const douyinFallbackFixed = await until(function () {
    const b = lsMarks().find(function (x) {
      return x.url === 'https://www.douyin.com/video/123';
    });
    return b && b.title === '抖音-记录美好生活';
  }, 15000);
  check(douyinFallbackFixed, '接口只返回域名时逐级降级，最终拿到真实标题「抖音-记录美好生活」');
  const gogoIdx = douyinCalls.findIndex(function (u) { return u.indexOf('service.gogoing.work') > -1; });
  const microIdx = douyinCalls.findIndex(function (u) { return u.indexOf('microlink') > -1; });
  const allIdx = douyinCalls.findIndex(function (u) { return u.indexOf('allorigins') > -1; });
  check(gogoIdx > -1, '先请求 gogoing 远程解析接口');
  check(microIdx > gogoIdx, '接口返回无效标题（www.douyin.com）后回退 microlink');
  check(allIdx > microIdx, 'microlink 只返回域名时继续回退 allorigins');
  check(
    !douyinCalls.some(function (u) { return /codetabs|cors\.lol/.test(u); }),
    '拿到真实标题后不再请求后续代理'
  );

  console.log('\n设置面板：可批量补抓缺失标题');
  $('btnMore').click();
  await sleep(150);
  var setItem2 = Array.prototype.find.call(q('#moreMenu div'), function (d) {
    return d.getAttribute('data-k') === 'settings';
  });
  setItem2.click();
  await sleep(250);
  check(!!$('settingsBody').querySelector('[data-s="refetch"]'), '设置面板含「重新抓取缺失标题」按钮');
  $('maskSettings').querySelector('[data-close="maskSettings"]').click();
  await sleep(150);

  console.log('\nfile:// 直接打开：无需本地服务，标题直连 gogoing 远程接口');
  const fileCalls = [];
  const fileDom = new JSDOM(html, {
    url: 'file:///D:/file/bookmark/index.html',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse: function (w) {
      const data = Object.create(null);
      Object.defineProperty(w, 'localStorage', {
        configurable: true,
        value: {
          getItem: function (k) {
            return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null;
          },
          setItem: function (k, v) {
            data[k] = String(v);
          },
          removeItem: function (k) {
            delete data[k];
          },
          clear: function () {
            Object.keys(data).forEach(function (k) {
              delete data[k];
            });
          }
        }
      });
      w.confirm = function () {
        return true;
      };
      w.fetch = function (u, opts) {
        const url = String(u);
        fileCalls.push({ url: url, opts: opts || {} });
        if (url.indexOf('https://service.gogoing.work/api/bookmark/analysis') === 0) {
          return Promise.resolve({
            ok: true,
            status: 200,
            text: function () {
              return Promise.resolve(
                JSON.stringify({
                  status: 200,
                  error_code: 0,
                  type: 'object',
                  data: {
                    title: '【抖音】记录美好生活',
                    url: 'https://www.douyin.com/',
                    icon: 'https://cdn.gogoing.work/bookmark/www.douyin.com.png'
                  }
                })
              );
            }
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          text: function () {
            return Promise.resolve('');
          }
        });
      };
    }
  });
  const fileWin = fileDom.window;
  const fileDoc = fileWin.document;
  fileWin.addEventListener('error', function (e) {
    errors.push('file window.onerror: ' + (e.message || e));
  });
  if (!fileWin.URL.createObjectURL) {
    fileWin.URL.createObjectURL = function () {
      return 'blob:stub';
    };
    fileWin.URL.revokeObjectURL = function () {};
  }
  ['util.js', 'store.js', 'parser.js', 'app.js'].forEach(function (f) {
    const s = fileDoc.createElement('script');
    s.textContent = fs.readFileSync(path.join(root, 'assets', 'js', f), 'utf8');
    fileDoc.body.appendChild(s);
  });
  await sleep(350);

  check(fileWin.location.protocol === 'file:' && fileWin.location.origin === 'null', 'file:// 页面 origin 为 null');
  check(!fileDoc.getElementById('serviceNotice'), '页面没有本地服务提示条 / 重试按钮');
  check(!fileDoc.getElementById('btnRetryService'), '页面没有「重新检测」按钮');
  check(
    !fileCalls.some(function (c) {
      return /127\.0\.0\.1|localhost|\/api\/title|\/api\/health|start\.bat/.test(c.url);
    }),
    'file:// 打开不会探测或请求任何本地服务',
    fileCalls.map(function (c) { return c.url; }).join(' | ')
  );

  fileDoc.getElementById('btnAdd').click();
  await sleep(150);
  fileDoc.getElementById('editUrl').value = 'https://www.douyin.com/';
  fileDoc.getElementById('editName').value = '';
  fileDoc.getElementById('btnSaveEdit').click();
  const fileDouyin = await until(function () {
    return JSON.parse(fileWin.localStorage.getItem('bookmark-manager:v1') || '[]').some(function (b) {
      return b.url === 'https://www.douyin.com/' && b.title === '抖音-记录美好生活';
    });
  }, 8000);
  check(fileDouyin, 'file:// 下保存抖音书签后通过远程接口更新为真实标题「抖音-记录美好生活」');
  const fileDouyinRec = JSON.parse(fileWin.localStorage.getItem('bookmark-manager:v1') || '[]').find(function (b) {
    return b.url === 'https://www.douyin.com/';
  });
  check(
    !!fileDouyinRec && fileDouyinRec.icon === 'https://cdn.gogoing.work/bookmark/www.douyin.com.png',
    'file:// 下同样把接口返回的 icon 存入本地记录',
    '实际 ' + (fileDouyinRec && fileDouyinRec.icon)
  );
  const fileFavImg = fileDoc.querySelector('#grid .favicon img');
  check(
    !!fileFavImg && /^https:\/\/favicon\.yandex\.net\//.test(fileFavImg.getAttribute('src') || ''),
    'file:// 下图标由浏览器直接请求 Yandex 图标源（不依赖本地服务）',
    fileFavImg && fileFavImg.getAttribute('src')
  );

  const fileIsGogo = function (c) {
    return c.url.indexOf('https://service.gogoing.work/api/bookmark/analysis') === 0;
  };
  const fileTitleCalls = fileCalls.filter(fileIsGogo);
  check(
    fileTitleCalls.length > 0,
    'file:// 下标题请求发往绝对地址 https://service.gogoing.work/api/bookmark/analysis',
    fileCalls.map(function (c) { return c.url; }).join(' | ')
  );
  check(
    fileTitleCalls.length > 0 &&
      fileTitleCalls[0].opts.method === 'POST' &&
      JSON.parse(fileTitleCalls[0].opts.body).url === 'https://www.douyin.com/',
    'file:// 下同样以 POST 发送 { url: 目标网址 }'
  );
  const fileHeaders = (fileTitleCalls[0] && fileTitleCalls[0].opts.headers) || {};
  check(
    /^\d{10}$/.test(String(fileHeaders.timestamp)) &&
      fileHeaders.version === '1.2.20' &&
      fileHeaders.sign === fileWin.BMUtil.md5('D8PtfV1Lx1B3m9Yf2HdXjRIiMGIfOXik' + fileHeaders.timestamp),
    'file:// 下 timestamp / version / sign 请求头正确'
  );
  check(
    fileTitleCalls.length > 0 &&
      /[?&]_=\d+/.test(fileTitleCalls[0].url) &&
      fileTitleCalls[0].opts.cache === 'no-store',
    'file:// 下同样带时间戳与 no-store'
  );
  check(
    !fileCalls.some(function (c) {
      return /microlink|allorigins|codetabs|cors\.lol/.test(c.url);
    }),
    'file:// 下远程接口成功时不会请求公共代理'
  );

  const fileTitleCount = fileTitleCalls.length;
  fileDoc.querySelector('#grid [data-act="visit"]').click();
  const fileRevisited = await until(function () {
    return fileCalls.filter(fileIsGogo).length > fileTitleCount;
  }, 3000);
  check(fileRevisited, 'file:// 下每次点击书签都会重新请求远程解析接口');

  console.log('\n最终检查');
  check(errors.length === 0, '全流程无 JS 报错', errors.join(' | '));

  console.log('\n' + '-'.repeat(46));
  console.log(fail === 0 ? `冒烟全部通过：${pass} 项` : `通过 ${pass} 项，失败 ${fail} 项`);
  fileDom.window.close();
  dom.window.close();
  process.exit(fail === 0 ? 0 : 1);
})().catch(function (e) {
  console.error('\n冒烟测试异常：', e);
  process.exit(1);
});

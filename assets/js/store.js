/* global window, indexedDB */
(function (global) {
  'use strict';

  var DB_NAME = 'bookmark-manager';
  var DB_VERSION = 2;
  var STORE = 'bookmarks';
  var FSTORE = 'folders';
  var LS_KEY = 'bookmark-manager:v1';
  var LS_FOLDERS_KEY = 'bookmark-manager:folders:v1';

  /**
   * 存储层：优先 IndexedDB（容量大、适合几千条以上），
   * 在 file:// 协议等 opaque origin 环境下自动降级到 localStorage。
   * 对外统一暴露异步 API。
   *
   * v2：新增 folders 存储（文件夹成为独立实体，支持拖拽排序与整体复制）。
   * 书签增加 folderId / order 字段；旧版 folder 路径字符串保留用于搜索与导出。
   */

  var driver = null;
  var driverName = '';

  /* ---------------- IndexedDB 驱动 ---------------- */

  var IdbDriver = {
    name: 'IndexedDB',
    _db: null,
    available: function () {
      if (typeof indexedDB === 'undefined' || !indexedDB) return false;
      // file:// 下 Chrome 会抛 SecurityError（opaque origin）
      try {
        return global.location.protocol !== 'file:';
      } catch (e) {
        return false;
      }
    },
    open: function () {
      var self = this;
      if (self._db) return Promise.resolve(self._db);
      return new Promise(function (resolve, reject) {
        var req;
        try {
          req = indexedDB.open(DB_NAME, DB_VERSION);
        } catch (e) {
          reject(e);
          return;
        }
        req.onupgradeneeded = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains(STORE)) {
            var os = db.createObjectStore(STORE, { keyPath: 'id' });
            os.createIndex('addedAt', 'addedAt');
            os.createIndex('dedupeKey', 'dedupeKey');
          }
          if (!db.objectStoreNames.contains(FSTORE)) {
            db.createObjectStore(FSTORE, { keyPath: 'id' });
          }
        };
        req.onsuccess = function () {
          self._db = req.result;
          resolve(self._db);
        };
        req.onerror = function () {
          reject(req.error || new Error('IndexedDB open failed'));
        };
        req.onblocked = function () {
          reject(new Error('IndexedDB blocked'));
        };
      });
    },
    /**
     * fn(store) 返回 Promise；事务 oncomplete 后再 resolve 外层。
     * storeName 缺省为书签表。
     */
    tx: function (mode, fn, storeName) {
      return this.open().then(function (db) {
        return new Promise(function (resolve, reject) {
          var t;
          try {
            t = db.transaction(storeName || STORE, mode);
          } catch (e) {
            reject(e);
            return;
          }
          var pending;
          try {
            pending = fn(t.objectStore(storeName || STORE));
          } catch (e) {
            reject(e);
            try {
              t.abort();
            } catch (_) {
              /* ignore */
            }
            return;
          }
          t.oncomplete = function () {
            if (pending && typeof pending.then === 'function') {
              pending.then(resolve, reject);
            } else {
              resolve(undefined);
            }
          };
          t.onerror = function () {
            reject(t.error || new Error('IndexedDB transaction error'));
          };
          t.onabort = function () {
            reject(t.error || new Error('IndexedDB transaction aborted'));
          };
        });
      });
    },
    _getAll: function (storeName) {
      return this.tx('readonly', function (os) {
        return new Promise(function (resolve, reject) {
          var req = os.getAll();
          req.onsuccess = function () {
            resolve(req.result || []);
          };
          req.onerror = function () {
            reject(req.error);
          };
        });
      }, storeName);
    },
    getAll: function () {
      return this._getAll(STORE);
    },
    getAllFolders: function () {
      return this._getAll(FSTORE);
    },
    _putMany: function (storeName, items) {
      var self = this;
      return this.tx('readwrite', function (os) {
        items.forEach(function (it) {
          os.put(self._sanitize(it));
        });
      }, storeName);
    },
    putMany: function (items) {
      return this._putMany(STORE, items);
    },
    putManyFolders: function (items) {
      return this._putMany(FSTORE, items);
    },
    _remove: function (storeName, ids) {
      var list = Array.isArray(ids) ? ids : [ids];
      return this.tx('readwrite', function (os) {
        list.forEach(function (id) {
          os.delete(id);
        });
      }, storeName);
    },
    remove: function (ids) {
      return this._remove(STORE, ids);
    },
    removeFolders: function (ids) {
      return this._remove(FSTORE, ids);
    },
    _clear: function (storeName) {
      return this.tx('readwrite', function (os) {
        os.clear();
      }, storeName);
    },
    clear: function () {
      return this._clear(STORE);
    },
    clearFolders: function () {
      return this._clear(FSTORE);
    },
    _sanitize: function (it) {
      // IndexedDB 无法结构化克隆 undefined / function
      return JSON.parse(JSON.stringify(it));
    },
    usage: function () {
      try {
        if (global.navigator && navigator.storage && navigator.storage.estimate) {
          return navigator.storage.estimate().then(function (e) {
            return e.usage || 0;
          });
        }
      } catch (e) {
        /* ignore */
      }
      return Promise.resolve(0);
    }
  };

  /* ---------------- localStorage 驱动 ---------------- */

  var LsDriver = {
    name: 'localStorage',
    _read: function (key) {
      try {
        var raw = global.localStorage.getItem(key);
        if (!raw) return [];
        var arr = JSON.parse(raw);
        return Array.isArray(arr) ? arr : [];
      } catch (e) {
        console.warn('[store] localStorage 读取失败', e);
        return [];
      }
    },
    _write: function (key, arr) {
      try {
        global.localStorage.setItem(key, JSON.stringify(arr));
      } catch (e) {
        console.warn('[store] localStorage 写入失败', e);
        throw new Error('本地存储空间不足（localStorage 上限约 5MB），请清理部分书签或导出备份后删除部分数据。');
      }
    },
    available: function () {
      try {
        var k = '__bm_probe__';
        global.localStorage.setItem(k, '1');
        global.localStorage.removeItem(k);
        return true;
      } catch (e) {
        return false;
      }
    },
    open: function () {
      return Promise.resolve(true);
    },
    _putMany: function (key, items) {
      var self = this;
      return Promise.resolve().then(function () {
        var all = self._read(key);
        var map = Object.create(null);
        all.forEach(function (it) {
          map[it.id] = it;
        });
        items.forEach(function (it) {
          map[it.id] = it;
        });
        self._write(
          key,
          Object.keys(map).map(function (k) {
            return map[k];
          })
        );
      });
    },
    getAll: function () {
      var self = this;
      return Promise.resolve(self._read(LS_KEY));
    },
    getAllFolders: function () {
      var self = this;
      return Promise.resolve(self._read(LS_FOLDERS_KEY));
    },
    putMany: function (items) {
      return this._putMany(LS_KEY, items);
    },
    putManyFolders: function (items) {
      return this._putMany(LS_FOLDERS_KEY, items);
    },
    _remove: function (key, ids) {
      var self = this;
      var list = Array.isArray(ids) ? ids : [ids];
      return Promise.resolve().then(function () {
        var set = Object.create(null);
        list.forEach(function (id) {
          set[id] = true;
        });
        self._write(
          key,
          self._read(key).filter(function (it) {
            return !set[it.id];
          })
        );
      });
    },
    remove: function (ids) {
      return this._remove(LS_KEY, ids);
    },
    removeFolders: function (ids) {
      return this._remove(LS_FOLDERS_KEY, ids);
    },
    clear: function () {
      return Promise.resolve().then(function () {
        try {
          global.localStorage.removeItem(LS_KEY);
        } catch (e) {
          /* ignore */
        }
      });
    },
    clearFolders: function () {
      return Promise.resolve().then(function () {
        try {
          global.localStorage.removeItem(LS_FOLDERS_KEY);
        } catch (e) {
          /* ignore */
        }
      });
    },
    usage: function () {
      try {
        var raw =
          (global.localStorage.getItem(LS_KEY) || '') + (global.localStorage.getItem(LS_FOLDERS_KEY) || '');
        return Promise.resolve(raw.length * 2); // UTF-16 估算
      } catch (e) {
        return Promise.resolve(0);
      }
    }
  };

  /* ---------------- 对外 API ---------------- */

  var Store = {
    init: function () {
      if (driver) return Promise.resolve(driverName);
      var candidates = [];
      if (IdbDriver.available()) candidates.push(IdbDriver);
      candidates.push(LsDriver);

      var attempt = function (i) {
        if (i >= candidates.length) {
          return Promise.reject(new Error('当前浏览器环境无法提供可用的本地存储'));
        }
        var d = candidates[i];
        return d
          .open()
          .then(function () {
            driver = d;
            driverName = d.name;
            return driverName;
          })
          .catch(function (err) {
            console.warn('[store] ' + d.name + ' 初始化失败，尝试降级', err);
            return attempt(i + 1);
          });
      };
      return attempt(0);
    },
    driverName: function () {
      return driverName || '未初始化';
    },
    _ensure: function () {
      if (!driver) return Store.init();
      return Promise.resolve(driverName);
    },
    /** 创建一条规范化的书签记录 */
    create: function (data) {
      var url = data.url || '';
      return {
        id: data.id || global.BMUtil.uid(),
        url: url,
        title: data.title || global.BMUtil.titleFromUrl(url),
        titleManual: !!data.titleManual,
        icon: global.BMUtil.normalizeIconUrl(data.icon),
        folderId: data.folderId || '',
        folder: data.folder || '',
        note: data.note || '',
        order: typeof data.order === 'number' ? data.order : Date.now(),
        addedAt: data.addedAt || Date.now(),
        updatedAt: data.updatedAt || Date.now(),
        source: data.source || 'manual',
        dedupeKey: data.dedupeKey || global.BMUtil.dedupeKey(url)
      };
    },
    /** 创建一条文件夹记录 */
    createFolder: function (data) {
      return {
        id: data.id || 'f_' + global.BMUtil.uid(),
        name: data.name || '新建文件夹',
        parentId: data.parentId || '',
        order: typeof data.order === 'number' ? data.order : Date.now()
      };
    },
    getAll: function () {
      return Store._ensure().then(function () {
        return driver.getAll();
      });
    },
    getAllFolders: function () {
      return Store._ensure().then(function () {
        return driver.getAllFolders();
      });
    },
    put: function (item) {
      return Store._ensure().then(function () {
        return driver.putMany([item]);
      });
    },
    putMany: function (items) {
      return Store._ensure().then(function () {
        return driver.putMany(items);
      });
    },
    putManyFolders: function (items) {
      return Store._ensure().then(function () {
        return driver.putManyFolders(items);
      });
    },
    remove: function (ids) {
      return Store._ensure().then(function () {
        return driver.remove(ids);
      });
    },
    removeFolders: function (ids) {
      return Store._ensure().then(function () {
        return driver.removeFolders(ids);
      });
    },
    clear: function () {
      return Store._ensure().then(function () {
        return driver.clear();
      });
    },
    clearFolders: function () {
      return Store._ensure().then(function () {
        return driver.clearFolders();
      });
    },
    usage: function () {
      return Store._ensure().then(function () {
        return driver.usage();
      });
    }
  };

  global.BMStore = Store;
})(window);

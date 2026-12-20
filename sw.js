/* 高数题库 Service Worker：页面有缓存时 3 秒内没拿到线上就先用缓存，后台继续更新；离线回退缓存；更新自动接管 */
const V = "gsx-v19";
const CORE = ["/", "/index.html", "/manifest.webmanifest", "/logo-192.png", "/logo-512.png"];
const NAV_WAIT_MS = 3200;

self.addEventListener("install", function (e) {
  self.skipWaiting();
  e.waitUntil(caches.open(V).then(function (c) {
    return Promise.all(CORE.map(function (u) {
      return new Promise(function (resolve) {
        var done = false;
        var finish = function () { if (!done) { done = true; resolve(); } };
        var timer = setTimeout(finish, 8000);
        fetch(new Request(u, { cache: "no-store" })).then(function (r) {
          if (r && r.ok) return c.put(u, r);
        }).catch(function () {}).then(function () { clearTimeout(timer); finish(); });
      });
    }));
  }));
});

self.addEventListener("message", function (e) {
  if (e.data && e.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (ks) {
      var oldCaches = ks.filter(function (k) { return k !== V; });
      var wasUpdate = oldCaches.length > 0;
      return caches.open(V).then(function (cur) {
        return cur.match("/index.html").then(function (has) {
          if (has || !oldCaches.length) return;
          /* 新缓存安装时没拿到首页（比如网络抖动）：先沿用旧缓存首页，避免更新后白屏 */
          var chain = Promise.resolve();
          oldCaches.forEach(function (k) {
            chain = chain.then(function () {
              return cur.match("/index.html").then(function (m) {
                if (m) return;
                return caches.open(k).then(function (old) {
                  return old.match("/index.html");
                }).then(function (om) {
                  if (om) return cur.put("/index.html", om);
                });
              });
            });
          });
          return chain;
        });
      }).then(function () {
        return Promise.all(oldCaches.map(function (k) { return caches.delete(k); }));
      }).then(function () {
        return self.clients.claim();
      }).then(function () {
        /* 只有从旧版本升级上来时才自动刷新所有窗口；首次安装不重复刷新刚打开的页面 */
        if (!wasUpdate) return;
        return self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (cs) {
          cs.forEach(function (c) {
            try {
              var p = c.navigate(c.url);
              if (p && p.catch) p.catch(function () {});
            } catch (err) {}
          });
        });
      });
    })
  );
});

self.addEventListener("fetch", function (e) {
  const req = e.request;
  if (req.method !== "GET") return;
  let url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== location.origin) return;

  /* App 端每次启动带 ?app= 时间戳：完全绕过 SW/缓存，直接向线上取最新页面 */
  if (url.searchParams && url.searchParams.has("app")) return;

  /* 下载、安装包、非页面文件一律放行：让浏览器自己处理附件下载 */
  if (/^\/(dl|app)(\/|$)/.test(url.pathname) || /\.(apk|zip|rar|7z|pdf|docx?|xlsx?)$/i.test(url.pathname)) return;

  if (req.mode === "navigate") {
    /* 只有题库首页本身才走“缓存兜底”；/download、/about 等其他页面必须走真实网络，
       不能把缓存的首页当成下载页返回，也不能把下载页写进首页缓存 */
    var isShell = url.pathname === "/" || url.pathname === "/index.html";
    if (!isShell) {
      e.respondWith(fetch(new Request(req.url, { cache: "no-store", credentials: "same-origin" })).catch(function () {
        return new Response("<!doctype html><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><body style='background:#0b1119;color:#dbe7ff;font-family:sans-serif;padding:40px'><h3>暂时连不上下载页</h3><p>请换个网络或用备用线路：<a style='color:#7fb3ff' href='https://gaoshu-tiku.pages.dev/download'>gaoshu-tiku.pages.dev/download</a></p></body>", { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } });
      }));
      return;
    }
    e.respondWith(caches.open(V).then(function (cache) {
      return cache.match("/index.html").then(function (m) {
        if (m) return m;
        return cache.match("/");
      }).then(function (cached) {
        const netPromise = fetch(new Request(req.url, { cache: "no-store", credentials: "same-origin" })).then(function (r) {
          const ct = (r.headers.get("content-type") || "").toLowerCase();
          const cd = (r.headers.get("content-disposition") || "").toLowerCase();
          if (r && r.ok && ct.indexOf("text/html") >= 0 && cd.indexOf("attachment") < 0) {
            cache.put("/index.html", r.clone()).catch(function () {});
            return r;
          }
          return cached || r;
        }).catch(function () {
          if (cached) return cached;
          return new Response("<!doctype html><meta charset='utf-8'><body style='background:#0b1119;color:#dbe7ff;font-family:sans-serif;padding:40px'><h3>暂时连不上题库</h3><p>请检查网络后重试。</p></body>", { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } });
        });
        if (!cached) return netPromise;
        /* 有缓存：最多等线上 3.2 秒，超时先用缓存打开，线上请求继续在后台把新版写入缓存 */
        return new Promise(function (resolve) {
          var settled = false;
          var finish = function (r) { if (settled) return; settled = true; resolve(r); };
          var timer = setTimeout(function () { finish(cached); }, NAV_WAIT_MS);
          netPromise.then(function (r) { clearTimeout(timer); finish(r); });
        });
      });
    }));
    return;
  }

  e.respondWith(
    fetch(new Request(req.url, { cache: "no-store", credentials: "same-origin" })).then(function (r) {
      if (r && r.ok) {
        const cp = r.clone();
        caches.open(V).then(function (c) { c.put(req, cp); }).catch(function () {});
      }
      return r;
    }).catch(function () {
      return caches.match(req);
    })
  );
});
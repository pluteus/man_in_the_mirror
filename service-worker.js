// VRMちゃんと！ Service Worker
// オフライン対応(同期アラームPWA v59のホログラム表示オフライン化と同じ方式):
//  - アプリシェル(index.html/about.html/manifest/アイコン)をプリキャッシュ
//  - three.js / three-vrm / MediaPipe等のCDNライブラリをプリキャッシュし、
//    オフラインでも表示エンジン・顔トラッキングが起動できるようにする
//  - アセット一覧テキスト(vrm.txt等)はネットワーク優先、失敗時はキャッシュ
//  - アセット本体(vrm/vrma/bgm/glb配下)はキャッシュ優先。一度オンラインで
//    表示・再生したものはキャッシュに残り、オフラインで再利用できる
//  - キャッシュはシェル/ライブラリ/アセットに分け、バージョン更新で
//    アセットキャッシュは消さない
// Gemini Live / YouTube / 広告等の外部API通信はキャッシュせず素通しする。

const CACHE_VERSION = 'v3';
const SHELL_CACHE = `vrmchanto-shell-${CACHE_VERSION}`;
const LIB_CACHE = 'vrmchanto-lib-v1';       // CDNライブラリ(バージョン固定URLのため更新時も保持)
const ASSET_CACHE = 'vrmchanto-assets-v1';  // モデル・モーション・BGM・背景・一覧テキスト

const SHELL_FILES = [
  './',
  './index.html',
  './about.html',
  './manifest.json',
  './icons/icon-72.png',
  './icons/icon-96.png',
  './icons/icon-128.png',
  './icons/icon-144.png',
  './icons/icon-152.png',
  './icons/icon-192.png',
  './icons/icon-384.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png',
];

// index.htmlのimportmap / import文 / FilesetResolver が実際に参照するCDN URL。
// three/addons配下の相対import先(GLTFLoader→BufferGeometryUtils、
// XRControllerModelFactory→motion-controllers、XRHandModelFactory→
// XRHandPrimitiveModel/XRHandMeshModel)も含める。ここに無いCDNファイル
// (WebXRコントローラープロファイル等)も、fetch時のキャッシュ優先処理で
// 一度オンラインで読めばキャッシュに残る。
const LIB_FILES = [
  'https://cdn.jsdelivr.net/npm/three@0.180.0/build/three.module.js',
  'https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/loaders/GLTFLoader.js',
  'https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/utils/BufferGeometryUtils.js',
  'https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/environments/RoomEnvironment.js',
  'https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/webxr/XRControllerModelFactory.js',
  'https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/webxr/XRHandModelFactory.js',
  'https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/webxr/XRHandPrimitiveModel.js',
  'https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/webxr/XRHandMeshModel.js',
  'https://cdn.jsdelivr.net/npm/three@0.180.0/examples/jsm/libs/motion-controllers.module.js',
  'https://cdn.jsdelivr.net/npm/@pixiv/three-vrm@3/lib/three-vrm.module.min.js',
  'https://cdn.jsdelivr.net/npm/@pixiv/three-vrm-animation@3/lib/three-vrm-animation.module.js',
  // 顔トラッキング(MediaPipe)。本体はimport文のURLそのまま、wasmは
  // FilesetResolver.forVisionTasks が読み込む実ファイル名。
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14',
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/vision_wasm_internal.js',
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/vision_wasm_internal.wasm',
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/vision_wasm_nosimd_internal.js',
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm/vision_wasm_nosimd_internal.wasm',
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_FILES)),
      // ライブラリは事前にキャッシュ(個別に失敗しても本体のインストールは続ける。
      // 失敗分はオンライン初回読込時のキャッシュ優先処理で拾う)
      caches.open(LIB_CACHE).then((cache) =>
        Promise.allSettled(LIB_FILES.map((u) => cache.add(u)))
      ),
    ]).then(() => self.skipWaiting())
  );
});

// 古いシェル/ライブラリキャッシュだけを削除する。アセットキャッシュは
// バージョン更新でも消さない(保存済みモデル・BGM等を失わないため)。
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) =>
            (key.startsWith('vrmchanto-shell-') && key !== SHELL_CACHE) ||
            (key.startsWith('vrmchanto-lib-') && key !== LIB_CACHE)
          )
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

// キャッシュ済み全文レスポンスから、Rangeリクエストに応じた206部分レスポンスを作る。
// (音声再生の部分取得でキャッシュを壊さないため。206自体はCache APIに保存できない)
async function partialResponse(cached, rangeHeader) {
  const buf = await cached.arrayBuffer();
  const total = buf.byteLength;
  const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader || '');
  let start = 0;
  let end = total - 1;
  if (m) {
    if (m[1] !== '') start = parseInt(m[1], 10);
    if (m[2] !== '') end = Math.min(parseInt(m[2], 10), total - 1);
    if (m[1] === '' && m[2] !== '') { // suffix range: bytes=-N
      start = Math.max(0, total - parseInt(m[2], 10));
      end = total - 1;
    }
  }
  if (start > end || start >= total) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` },
    });
  }
  const headers = new Headers(cached.headers);
  headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  headers.set('Content-Length', String(end - start + 1));
  headers.set('Accept-Ranges', 'bytes');
  return new Response(buf.slice(start, end + 1), { status: 206, headers });
}

// キャッシュ優先。ミス時はネットワークから取得してキャッシュへ保存する。
// Rangeリクエストは、キャッシュ済み全文から206を切り出して返す。
// 未キャッシュで先頭からのRange(bytes=0-等)の場合は全文を取得して
// キャッシュしてから206を返す(再生したBGMがオフライン保存される)。
// 途中からのRange(シーク)で未キャッシュの場合は素通しする。
async function cacheFirst(cacheName, req) {
  const cache = await caches.open(cacheName);
  const range = req.headers.get('range');
  const hit = await cache.match(req, { ignoreSearch: false });
  if (hit) {
    if (range) return partialResponse(hit, range);
    // CDN側でリダイレクトされた応答(@mediapipe/tasks-vision入口等)は
    // redirectedフラグを落として返し、module読込で弾かれないようにする
    if (hit.redirected) {
      return new Response(hit.body, {
        status: hit.status,
        statusText: hit.statusText,
        headers: hit.headers,
      });
    }
    return hit;
  }
  if (range && !/^bytes=0-/.test(range)) {
    return fetch(req);
  }
  const res = await fetch(range ? new Request(req.url, { credentials: req.credentials }) : req);
  if (res.ok && res.status === 200) {
    await cache.put(req.url, res.clone());
    if (range) return partialResponse(res, range);
  }
  return res;
}

// ネットワーク優先。成功時はキャッシュを更新し、失敗時はキャッシュを返す。
async function networkFirst(cacheName, req) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req);
    if (res.ok && res.status === 200) {
      await cache.put(req, res.clone());
    }
    return res;
  } catch (err) {
    const hit = await cache.match(req);
    if (hit) return hit;
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // CDNライブラリ(jsdelivr)とMediaPipeモデル: キャッシュ優先。
  // jsdelivr / storage.googleapis.com はCORS対応のため通常レスポンスとして
  // キャッシュでき、module scriptにもそのまま返せる。
  if (url.hostname === 'cdn.jsdelivr.net' ||
      (url.hostname === 'storage.googleapis.com' && url.pathname.startsWith('/mediapipe-models/'))) {
    event.respondWith(cacheFirst(LIB_CACHE, req));
    return;
  }

  // 外部API(Gemini/YouTube/広告/逆ジオコーディング等)は素通し
  if (url.origin !== self.location.origin) return;

  const scopePath = new URL(self.registration.scope).pathname;
  const rel = url.pathname.startsWith(scopePath) ? url.pathname.slice(scopePath.length) : null;

  // アセット一覧テキスト: ネットワーク優先、オフライン時はキャッシュ
  if (rel !== null && /^(vrm|vrma|bgm|glb)\.txt$/.test(rel)) {
    event.respondWith(networkFirst(ASSET_CACHE, req));
    return;
  }

  // アセット本体(モデル・モーション・BGM・背景・サムネイル): キャッシュ優先
  if (rel !== null && /^(vrm|vrma|bgm|glb)\//.test(rel)) {
    event.respondWith(cacheFirst(ASSET_CACHE, req));
    return;
  }

  // アプリシェル・ナビゲーション: ネットワーク優先、オフライン時はキャッシュ
  const isShellFile =
    SHELL_FILES.some((f) => url.pathname.endsWith(f.replace('./', '/'))) ||
    rel === '' ||
    req.mode === 'navigate';
  if (isShellFile) {
    event.respondWith(
      networkFirst(SHELL_CACHE, req).catch(() => caches.match('./index.html'))
    );
    return;
  }

  // その他の同一オリジンファイル: キャッシュにあれば返し、無ければネットワーク
  event.respondWith(
    caches.match(req).then((hit) => hit || fetch(req))
  );
});

/* 머더 미스터리 리소스 Service Worker
 * 시나리오 리소스(/scenarios/**)만 맡는다. 페이지, _next, API 요청은 건드리지 않는다.
 * 대기실에서 페이지가 Cache API(mm-assets-v1-*)에 미리 넣어 둔 파일을 바로 응답하고,
 * 영상·오디오의 Range 요청은 캐시된 전체 응답에서 잘라 206으로 준다.
 * 캐시 이름 규칙은 src/lib/preload/cache-store.ts와 맞춘다.
 */
const CACHE_PREFIX = "mm-assets-v1-";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith("/scenarios/")) return;
  event.respondWith(respond(request, url));
});

/** 최근에 만든 캐시부터 찾는다 (같은 경로가 여러 버전에 있으면 새 버전이 이긴다) */
async function assetCaches() {
  const names = (await caches.keys()).filter((n) => n.startsWith(CACHE_PREFIX));
  return names.reverse();
}

async function match(url) {
  for (const name of await assetCaches()) {
    const cache = await caches.open(name);
    const hit = await cache.match(url.pathname, { ignoreSearch: true });
    if (hit) return { hit, cache };
  }
  return null;
}

async function respond(request, url) {
  const range = request.headers.get("range");
  const found = await match(url);
  if (found) return range ? partial(found.hit, range) : found.hit;
  if (range) return fetch(request);
  const response = await fetch(request);
  // 미리 받지 않은 파일(얻은 단서 이미지 등)도 받은 김에 가장 최근 캐시에 넣어 둔다 (재접속 대비)
  if (response.ok && response.status === 200) {
    const [latest] = await assetCaches();
    if (latest) {
      const copy = response.clone();
      caches
        .open(latest)
        .then((c) => c.put(url.pathname, copy))
        .catch(() => {});
    }
  }
  return response;
}

async function partial(response, header) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  const buffer = await response.arrayBuffer();
  const size = buffer.byteLength;
  if (!m)
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  let start = m[1] === "" ? size - Number(m[2]) : Number(m[1]);
  let end = m[1] !== "" && m[2] !== "" ? Number(m[2]) : size - 1;
  start = Math.max(0, start);
  end = Math.min(end, size - 1);
  if (start > end)
    return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
  const headers = new Headers(response.headers);
  headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  headers.set("Content-Length", String(end - start + 1));
  headers.set("Accept-Ranges", "bytes");
  return new Response(buffer.slice(start, end + 1), {
    status: 206,
    statusText: "Partial Content",
    headers,
  });
}

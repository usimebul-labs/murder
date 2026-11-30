/**
 * 시나리오 리소스 캐시 (Cache API).
 * 캐시 이름 = mm-assets-v1-<시나리오 버전 id>. 발행된 버전(scenario_versions)은 바뀌지 않으므로
 * 이름이 같으면 내용도 같다. 개발용 sample 시나리오는 배포마다 파일이 바뀔 수 있어 빌드 id를 붙인다.
 * public/sw.js가 같은 접두사로 캐시를 찾는다. 형식을 바꾸면 v1을 올리고 sw.js도 함께 고친다.
 */
export const CACHE_PREFIX = "mm-assets-v1-";
const META_CACHE = "mm-assets-meta";
const META_URL = "/__mm/asset-caches.json";
/** 남겨 둘 시나리오 캐시 수 (지금 것 포함) */
const KEEP = 3;

const BUILD_ID = process.env.NEXT_PUBLIC_BUILD_ID || "dev";

export function cacheNameFor(scenarioVersionId: string): string {
  const id = scenarioVersionId === "sample" ? `sample-${BUILD_ID}` : scenarioVersionId;
  return `${CACHE_PREFIX}${id}`;
}

export function cacheSupported(): boolean {
  return typeof window !== "undefined" && "caches" in window && window.isSecureContext;
}

type Meta = Record<string, number>;

async function readMeta(): Promise<Meta> {
  try {
    const res = await (await caches.open(META_CACHE)).match(META_URL);
    return res ? ((await res.json()) as Meta) : {};
  } catch {
    return {};
  }
}

/**
 * 이 캐시를 방금 썼다고 적고, 오래된 캐시를 지운다.
 * 같은 sample 시나리오의 이전 빌드 캐시는 바로 지운다 (같은 경로에 다른 내용이 남지 않게).
 */
export async function touchAndPrune(current: string): Promise<void> {
  if (!cacheSupported()) return;
  try {
    const meta = await readMeta();
    meta[current] = Date.now();
    const names = (await caches.keys()).filter((n) => n.startsWith(CACHE_PREFIX));
    const family = (n: string) => n.startsWith(`${CACHE_PREFIX}sample-`);
    const doomed = new Set(names.filter((n) => n !== current && family(n) && family(current)));
    const rest = names
      .filter((n) => n !== current && !doomed.has(n))
      .sort((a, b) => (meta[b] ?? 0) - (meta[a] ?? 0));
    for (const n of rest.slice(KEEP - 1)) doomed.add(n);
    await Promise.all([...doomed].map((n) => caches.delete(n)));
    for (const n of Object.keys(meta)) if (doomed.has(n) || !names.includes(n)) delete meta[n];
    meta[current] = Date.now();
    await (await caches.open(META_CACHE)).put(
      META_URL,
      new Response(JSON.stringify(meta), { headers: { "Content-Type": "application/json" } }),
    );
  } catch {
    // 캐시를 못 써도 게임은 그대로 진행된다 (필요할 때 받는다)
  }
}

/** Service Worker 등록. 리소스를 캐시에서 바로 응답하게 한다 */
export function registerAssetWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  if (process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_ASSET_SW !== "1") return;
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

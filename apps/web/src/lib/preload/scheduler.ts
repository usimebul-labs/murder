import type { AssetEntry, AssetKind, AssetTier } from "@mm/scenario-schema";
import { assetUrl } from "./asset-url";
import { cacheSupported } from "./cache-store";

/**
 * 대기실에서 시작하는 사전 캐싱 큐.
 * 우선순위(tier) 0은 바로, 나머지는 유휴 시간에 하나씩 꺼내 Cache API에 넣는다.
 * 페이즈가 바뀌면 지난 페이즈에서만 쓰는 항목은 버린다.
 * 화면이 지금 필요한 파일은 이 큐와 상관없이 보통 요청으로 받는다 (Service Worker가 캐시에 넣는다).
 */

export interface PreloadProgress {
  /** 받기로 한 항목 수 (데이터 절약·용량 때문에 뺀 것 제외) */
  total: number;
  done: number;
  failed: number;
  /** 대기실 단계(tier 0)를 다 받았는지 */
  essentialReady: boolean;
  /** 네트워크·용량 때문에 줄여서 받는 중 */
  limited: boolean;
}

interface Item {
  url: string;
  kind: AssetKind;
  tier: AssetTier;
  firstPhase: number;
  bytes?: number;
  attempts: number;
  state: "queued" | "loading" | "done" | "failed" | "skipped";
}

const LOBBY_CONCURRENCY = 3;
const PLAYING_CONCURRENCY = 1;
/** 시나리오 하나에 쓸 최대 용량 */
const BUDGET_BYTES = 300 * 1024 * 1024;
const RETRY_MS = [1000, 4000];
/** 페이즈가 바뀐 직후 큰 파일(영상)은 이만큼 쉬었다가 받는다 (전환 화면·음성과 대역폭을 나누지 않게) */
const SETTLE_MS = 5000;

type Connection = { saveData?: boolean; effectiveType?: string };

function slowNetwork(): boolean {
  const c = (navigator as Navigator & { connection?: Connection }).connection;
  return !!c && (!!c.saveData || ["slow-2g", "2g", "3g"].includes(c.effectiveType ?? ""));
}

/** 우선순위 → 처음 쓰는 페이즈 → 작은 파일 순 */
const compare = (a: Item, b: Item) =>
  a.tier - b.tier ||
  a.firstPhase - b.firstPhase ||
  (a.bytes ?? Number.MAX_SAFE_INTEGER) - (b.bytes ?? Number.MAX_SAFE_INTEGER);

const idle = (fn: () => void) => {
  const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: object) => number };
  if (w.requestIdleCallback) w.requestIdleCallback(fn, { timeout: 2000 });
  else setTimeout(fn, 200);
};

export class AssetPreloader {
  private items = new Map<string, Item>();
  private active = 0;
  private phase = -1;
  private playing = false;
  private stopped = false;
  private limited = false;
  private budget = BUDGET_BYTES;
  private usedBytes = 0;
  private settleUntil = 0;
  private cache: Promise<Cache | null>;
  private warm = new Map<string, HTMLImageElement>();

  constructor(
    cacheName: string,
    private onProgress: (p: PreloadProgress) => void,
  ) {
    this.cache = cacheSupported()
      ? caches.open(cacheName).catch(() => null)
      : Promise.resolve(null);
    document.addEventListener("visibilitychange", this.pump);
    void this.measureBudget();
  }

  stop() {
    this.stopped = true;
    document.removeEventListener("visibilitychange", this.pump);
    this.warm.clear();
  }

  /** 매니페스트를 넣는다. 이미 있는 항목은 그대로 둔다 */
  setManifest(entries: AssetEntry[]) {
    const slow = slowNetwork();
    for (const e of entries) {
      const url = assetUrl(e.key);
      if (this.items.has(url)) continue;
      // 데이터 절약·느린 회선이면 대기실 단계만 받고 나머지는 필요할 때 받는다
      const skip = slow && e.tier > 0;
      if (skip) this.limited = true;
      this.items.set(url, {
        url,
        kind: e.kind,
        tier: e.tier,
        firstPhase: e.firstPhase,
        bytes: e.bytes,
        attempts: 0,
        state: skip ? "skipped" : "queued",
      });
    }
    void this.markCached();
  }

  /** 곧 쓸 파일을 맨 앞에 넣는다 (결말 미디어 등) */
  prefetch(entries: { key: string; kind: AssetKind; bytes?: number }[]) {
    for (const e of entries) {
      const url = assetUrl(e.key);
      const prev = this.items.get(url);
      if (prev && prev.state !== "skipped") {
        prev.tier = 0;
        continue;
      }
      this.items.set(url, {
        url,
        kind: e.kind,
        tier: 0,
        firstPhase: this.phase,
        bytes: e.bytes,
        attempts: 0,
        state: "queued",
      });
    }
    this.emit();
    this.pump();
  }

  /** 지금 페이즈(-1 = 대기실)와 게임 진행 여부. 지난 페이즈에서만 쓰는 항목은 버린다 */
  setPhase(phaseIndex: number, playing: boolean) {
    if (phaseIndex !== this.phase) this.settleUntil = Date.now() + SETTLE_MS;
    this.phase = phaseIndex;
    this.playing = playing;
    for (const item of this.items.values()) {
      if (item.state === "queued" && item.firstPhase < phaseIndex && item.firstPhase >= 0)
        item.state = "skipped";
    }
    this.warmNext();
    this.emit();
    this.pump();
  }

  private async measureBudget() {
    try {
      const est = await navigator.storage?.estimate?.();
      if (est?.quota !== undefined) {
        const free = est.quota - (est.usage ?? 0);
        this.budget = Math.min(BUDGET_BYTES, Math.max(0, free * 0.5));
      }
    } catch {}
  }

  /** 이미 캐시에 있는 항목은 받은 것으로 친다 */
  private async markCached() {
    const cache = await this.cache;
    if (cache) {
      await Promise.all(
        [...this.items.values()].map(async (item) => {
          if (item.state !== "queued") return;
          const hit = await cache.match(item.url).catch(() => undefined);
          if (hit && item.state === "queued") item.state = "done";
        }),
      );
    }
    this.emit();
    this.pump();
  }

  private next(): Item | undefined {
    const now = Date.now();
    let best: Item | undefined;
    for (const item of this.items.values()) {
      if (item.state !== "queued") continue;
      // 게임 중에는 큰 영상을 전환 직후 잠깐 미룬다
      if (this.playing && item.kind === "video" && item.tier > 0 && now < this.settleUntil)
        continue;
      if (!best || compare(item, best) < 0) best = item;
    }
    return best;
  }

  private pump = () => {
    if (this.stopped || document.visibilityState === "hidden") return;
    const limit = this.playing ? PLAYING_CONCURRENCY : LOBBY_CONCURRENCY;
    while (this.active < limit) {
      const item = this.next();
      if (!item) {
        if (this.playing && Date.now() < this.settleUntil)
          setTimeout(this.pump, this.settleUntil - Date.now() + 50);
        return;
      }
      if (item.bytes && this.usedBytes + item.bytes > this.budget && item.tier > 0) {
        item.state = "skipped";
        this.limited = true;
        continue;
      }
      item.state = "loading";
      this.active += 1;
      // 대기실 단계는 바로, 나머지는 브라우저가 한가할 때
      if (item.tier === 0) void this.load(item);
      else idle(() => void this.load(item));
    }
  };

  private async load(item: Item) {
    try {
      const res = await fetch(item.url, {
        priority: item.tier === 0 ? "auto" : "low",
        credentials: "same-origin",
      } as RequestInit);
      if (!res.ok || res.status !== 200) throw new Error(String(res.status));
      const cache = await this.cache;
      if (cache) await cache.put(item.url, res.clone());
      else await res.arrayBuffer(); // 캐시를 못 쓰면 HTTP 캐시라도 데운다
      this.usedBytes += Number(res.headers.get("content-length")) || item.bytes || 0;
      item.state = "done";
    } catch {
      item.attempts += 1;
      const wait = RETRY_MS[item.attempts - 1];
      if (wait === undefined) item.state = "failed";
      else {
        item.state = "loading";
        this.active -= 1;
        setTimeout(() => {
          if (item.state === "loading") item.state = "queued";
          this.pump();
        }, wait);
        this.emit();
        return;
      }
    }
    this.active -= 1;
    this.emit();
    this.pump();
  }

  /** 다음 페이즈 이미지를 메모리에서 미리 디코딩해 전환 순간 끊기지 않게 한다 */
  private warmNext() {
    const target = this.phase + 1;
    for (const item of this.items.values()) {
      if (item.kind !== "image" || item.firstPhase !== target || this.warm.has(item.url)) continue;
      const img = new Image();
      img.decoding = "async";
      img.src = item.url;
      img.decode?.().catch(() => {});
      this.warm.set(item.url, img);
    }
  }

  private emit() {
    const all = [...this.items.values()].filter((i) => i.state !== "skipped");
    const done = all.filter((i) => i.state === "done").length;
    const failed = all.filter((i) => i.state === "failed").length;
    this.onProgress({
      total: all.length,
      done,
      failed,
      essentialReady: all
        .filter((i) => i.tier === 0)
        .every((i) => i.state === "done" || i.state === "failed"),
      limited: this.limited,
    });
  }
}

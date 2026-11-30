import type { PublicScenario } from "./public.js";
import type { MediaAsset, MediaCue, MediaTrigger, Scenario } from "./schema.js";

/**
 * 사전 캐싱 매니페스트.
 * 대기실에서 미리 받아도 되는 리소스(공개 시나리오에 있는 것)만 모은다.
 * 단서 이미지, 특정 단서·인물·결말에 묶인 미디어는 여기에 들어오지 않는다.
 */

/** 클라이언트에 보내는 미디어 에셋 정보 (큐·사전 캐싱 공통) */
export interface MediaAssetRef {
  id: string;
  kind: "audio" | "video";
  key: string;
  durationSec?: number;
  loop: boolean;
  volume: number;
  posterKey?: string;
  bytes?: number;
}

/** 공개 시나리오에 실리는 미디어 에셋: 처음 쓰이는 페이즈가 붙는다 */
export interface PublicMediaAsset extends MediaAssetRef {
  /** 처음 쓰이는 페이즈 인덱스 (-1 = 대기실) */
  firstPhase: number;
}

export type AssetKind = "image" | "audio" | "video";
/** 0 = 대기실·첫 화면, 1 = 곧 쓰는 것, 2 = 나머지 */
export type AssetTier = 0 | 1 | 2;

export interface AssetEntry {
  key: string;
  kind: AssetKind;
  /** 처음 쓰이는 페이즈 인덱스 (-1 = 대기실) */
  firstPhase: number;
  tier: AssetTier;
  bytes?: number;
}

export function toMediaAssetRef(a: MediaAsset): MediaAssetRef {
  return {
    id: a.id,
    kind: a.kind,
    key: a.key,
    durationSec: a.durationSec,
    loop: a.loop,
    volume: a.volume,
    posterKey: a.posterKey,
    bytes: a.bytes,
  };
}

type PhaseLike = { id: string; kind: string };

/** 트리거가 처음 일어날 수 있는 페이즈 인덱스. 페이즈와 무관하면 undefined */
export function triggerPhaseIndex(on: MediaTrigger, phases: PhaseLike[]): number | undefined {
  const indexOf = (pred: (p: PhaseLike) => boolean) => {
    const i = phases.findIndex(pred);
    return i < 0 ? undefined : i;
  };
  switch (on.kind) {
    case "lobby":
      return -1;
    case "phase-enter":
    case "phase-exit":
    case "phase-remaining":
      return indexOf((p) => p.id === on.phaseId);
    case "clue-acquired":
      return indexOf((p) => p.kind === "investigation" || p.kind === "reading");
    case "clue-revealed":
    case "clue-handed":
    case "whisper-start":
      return indexOf((p) => p.kind === "discussion");
    case "vote-revealed":
      return indexOf((p) => p.kind === "vote");
    case "ending":
      return indexOf((p) => p.kind === "ending");
  }
}

/**
 * 비밀과 무관한 큐인지: 모두가 볼 수 있는 시점에, 특정 단서·인물·결말에 묶이지 않고, 추가 조건이 없다.
 * 이런 큐에만 쓰이는 미디어는 대기실에서 미리 받는다.
 */
export function isPublicCue(cue: MediaCue): boolean {
  if (cue.when) return false;
  if (typeof cue.audience === "object") return false;
  const on = cue.on;
  switch (on.kind) {
    case "lobby":
    case "phase-enter":
    case "phase-exit":
    case "phase-remaining":
    case "whisper-start":
    case "vote-revealed":
      return true;
    case "clue-acquired":
    case "clue-revealed":
    case "clue-handed":
      return !on.clueId;
    case "ending":
      return false;
  }
}

/** 대기실에서 미리 받을 미디어 에셋 (처음 쓰이는 페이즈 순) */
export function publicMediaAssets(s: Scenario): PublicMediaAsset[] {
  const out: PublicMediaAsset[] = [];
  for (const asset of s.media.assets) {
    if (asset.preload === "lazy") continue;
    const cues = s.media.cues.filter((c) => "assetId" in c.action && c.action.assetId === asset.id);
    if (cues.length === 0 || !cues.every(isPublicCue)) continue;
    const phases = cues
      .map((c) => triggerPhaseIndex(c.on, s.phases))
      .filter((i): i is number => i !== undefined);
    if (phases.length === 0) continue;
    out.push({ ...toMediaAssetRef(asset), firstPhase: Math.min(...phases) });
  }
  return out.sort((a, b) => a.firstPhase - b.firstPhase);
}

/** 미리 받지 않는 미디어 중 이 결말에서 쓰는 것 (결말이 정해지면 서버가 미리 받으라고 보낸다) */
export function endingMediaAssets(s: Scenario, endingId: string): MediaAssetRef[] {
  const ids = new Set(
    s.media.cues
      .filter((c) => c.on.kind === "ending" && c.on.endingId === endingId)
      .flatMap((c) => ("assetId" in c.action ? [c.action.assetId] : [])),
  );
  return s.media.assets.filter((a) => ids.has(a.id)).map(toMediaAssetRef);
}

function tierOf(firstPhase: number): AssetTier {
  if (firstPhase <= 0) return 0;
  if (firstPhase <= 2) return 1;
  return 2;
}

/**
 * 공개 시나리오에서 사전 캐싱할 리소스 목록을 만든다. 우선순위(tier) → 처음 쓰이는 페이즈 → 작은 파일 순.
 * 클라이언트는 이미 받는 scenario:public으로 계산하므로 서버 메시지가 따로 필요 없다.
 */
export function collectPublicAssets(s: PublicScenario): AssetEntry[] {
  const byKey = new Map<string, AssetEntry>();
  const add = (key: string | undefined, kind: AssetKind, firstPhase: number, bytes?: number) => {
    if (!key) return;
    const prev = byKey.get(key);
    if (prev && prev.firstPhase <= firstPhase) return;
    byKey.set(key, { key, kind, firstPhase, tier: tierOf(firstPhase), bytes });
  };
  const phaseOf = (pred: (p: PhaseLike) => boolean, fallback: number) => {
    const i = s.phases.findIndex(pred);
    return i < 0 ? fallback : i;
  };
  const mapPhase = phaseOf((p) => p.kind === "investigation", 0);

  add(s.meta.coverImageKey, "image", -1);
  add(s.victim?.portraitKey, "image", 0);
  for (const c of s.characters) add(c.portraitKey, "image", 0);
  add(s.meta.mapImageKey, "image", mapPhase);
  for (const m of s.media.assets) {
    add(m.key, m.kind, m.firstPhase, m.bytes);
    add(m.posterKey, "image", m.firstPhase);
  }

  return [...byKey.values()].sort(
    (a, b) =>
      a.tier - b.tier ||
      a.firstPhase - b.firstPhase ||
      (a.bytes ?? Number.MAX_SAFE_INTEGER) - (b.bytes ?? Number.MAX_SAFE_INTEGER),
  );
}

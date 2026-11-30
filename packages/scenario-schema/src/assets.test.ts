import { describe, expect, it } from "vitest";
import {
  collectPublicAssets,
  endingMediaAssets,
  type MediaCue,
  migrateScenario,
  SCHEMA_VERSION,
  type Scenario,
  sampleScenario,
  toPublicScenario,
  validateScenario,
} from "./index.js";

const parsed = (): Scenario => {
  const r = validateScenario(structuredClone(sampleScenario));
  if (!r.ok) throw new Error(r.issues.map((i) => i.message).join(", "));
  return r.scenario;
};
const messages = (s: Scenario) => {
  const r = validateScenario(s);
  return r.ok ? [] : r.issues.map((i) => i.message);
};
const cue = (s: Scenario, id: string) => {
  const found = s.media.cues.find((c) => c.id === id);
  if (!found) throw new Error(id);
  return found as MediaCue;
};

describe("미디어 큐 검증", () => {
  it("없는 미디어·페이즈·결말을 찾는다", () => {
    const s = parsed();
    s.media.cues.push(
      {
        id: "x1",
        on: { kind: "lobby" },
        audience: "all",
        once: true,
        action: { kind: "sfx", assetId: "nope" },
      },
      {
        id: "x2",
        on: { kind: "phase-enter", phaseId: "nope" },
        audience: "all",
        once: true,
        action: { kind: "sfx", assetId: "clock" },
      },
      {
        id: "x3",
        on: { kind: "ending", endingId: "nope" },
        audience: "all",
        once: true,
        action: { kind: "sfx", assetId: "clock" },
      },
    );
    const m = messages(s);
    expect(m.some((x) => x.includes("없는 미디어"))).toBe(true);
    expect(m.some((x) => x.includes("없는 페이즈"))).toBe(true);
    expect(m.some((x) => x.includes("없는 결말"))).toBe(true);
  });

  it("배경음은 모두에게만, 영상 자리에는 영상만 쓸 수 있다", () => {
    const s = parsed();
    cue(s, "lobby-theme").audience = { characterIds: ["edmund"] };
    cue(s, "verdict").action = {
      kind: "video",
      assetId: "gavel",
      display: "panel",
      skippable: true,
      holdPhase: false,
    };
    const m = messages(s);
    expect(m.some((x) => x.includes("배경음은 모두에게만"))).toBe(true);
    expect(m.some((x) => x.includes("영상만"))).toBe(true);
  });

  it("페이즈를 멈추는 영상은 길이가 있고 페이즈 시작에만 쓴다", () => {
    const s = parsed();
    const asset = s.media.assets.find((a) => a.id === "opening");
    if (asset) asset.durationSec = undefined;
    cue(s, "opening-film").on = { kind: "vote-revealed" };
    const m = messages(s);
    expect(m.some((x) => x.includes("durationSec"))).toBe(true);
    expect(m.some((x) => x.includes("phase-enter"))).toBe(true);
  });

  it("actor가 없는 트리거에 actor 대상을 쓰면 실패한다", () => {
    const s = parsed();
    cue(s, "verdict").audience = "actor";
    expect(messages(s).some((x) => x.includes("actor"))).toBe(true);
  });

  it("남은 시간 큐는 페이즈 시간보다 짧아야 한다", () => {
    const s = parsed();
    const c = cue(s, "vote-clock");
    if (c.on.kind === "phase-remaining") c.on.sec = 9999;
    expect(messages(s).some((x) => x.includes("페이즈 시간보다"))).toBe(true);
  });
});

describe("사전 캐싱 매니페스트", () => {
  it("공개 큐에만 쓰이는 미디어만 공개 시나리오에 실린다", () => {
    const pub = toPublicScenario(parsed());
    const ids = pub.media.assets.map((a) => a.id);
    expect(ids).toEqual(
      expect.arrayContaining(["theme", "opening", "rain", "clock", "reveal", "gavel"]),
    );
    // 특정 단서에 묶인 효과음, 결말 BGM은 빠진다
    expect(ids).not.toContain("sting");
    expect(ids).not.toContain("ending-justice");
    expect(JSON.stringify(pub)).not.toContain("cues");
  });

  it("단서 이미지는 매니페스트에 없고, 대기실·첫 화면 리소스가 먼저 온다", () => {
    const list = collectPublicAssets(toPublicScenario(parsed()));
    expect(list.some((a) => a.key.includes("/clues/"))).toBe(false);
    expect(list[0]?.firstPhase).toBe(-1);
    const keys = list.map((a) => a.key);
    expect(keys).toContain("scenarios/blackwood-manor/video/opening.mp4");
    expect(keys.indexOf("scenarios/blackwood-manor/audio/theme.mp3")).toBeLessThan(
      keys.indexOf("scenarios/blackwood-manor/map/floorplan.svg"),
    );
    for (let i = 1; i < list.length; i++)
      expect(list[i].tier).toBeGreaterThanOrEqual(list[i - 1].tier);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("조건이 붙은 큐나 특정 인물 대상 큐의 미디어는 미리 받지 않는다", () => {
    const s = parsed();
    cue(s, "verdict").when = { kind: "no-accused" };
    cue(s, "lobby-theme").audience = { characterIds: ["edmund"] };
    const ids = toPublicScenario(s).media.assets.map((a) => a.id);
    expect(ids).not.toContain("gavel");
    expect(ids).not.toContain("theme");
  });

  it("결말 미디어는 그 결말 것만 준다", () => {
    const s = parsed();
    expect(endingMediaAssets(s, "justice").map((a) => a.id)).toEqual(["ending-justice"]);
    expect(endingMediaAssets(s, "wrong")).toEqual([]);
  });
});

describe("v5 → v6", () => {
  it("미디어가 빈 목록으로 채워진다", () => {
    const { media: _m, ...rest } = structuredClone(sampleScenario);
    const up = migrateScenario({ ...rest, schemaVersion: 5 }) as {
      schemaVersion: number;
      media: unknown;
    };
    expect(up.schemaVersion).toBe(SCHEMA_VERSION);
    expect(up.media).toEqual({ assets: [], cues: [] });
    expect(validateScenario(up).ok).toBe(true);
  });
});

import { type Scenario, sampleScenario, validateScenario } from "@mm/scenario-schema";
import { describe, expect, it } from "vitest";
import type { GameFacts } from "./game-logic.js";
import { cueRecipients, cuesFor, onceKey, remainingCues } from "./media-cues.js";

const scenario = (): Scenario => {
  const r = validateScenario(structuredClone(sampleScenario));
  if (!r.ok) throw new Error("샘플 시나리오 검증 실패");
  return r.scenario;
};
const facts = (over: Partial<GameFacts> = {}): GameFacts => ({
  round: 1,
  owned: new Map(),
  collected: new Map(),
  publicClueIds: new Set(),
  votes: new Map(),
  accusedId: null,
  ...over,
});
const ids = (cues: { id: string }[]) => cues.map((c) => c.id);

describe("미디어 큐 판정", () => {
  it("페이즈 시작·대기실 큐를 찾는다", () => {
    const s = scenario();
    expect(ids(cuesFor(s, { kind: "lobby" }, facts()))).toEqual(["lobby-theme"]);
    expect(ids(cuesFor(s, { kind: "phase-enter", phaseId: "opening" }, facts()))).toEqual([
      "opening-film",
    ]);
    expect(cuesFor(s, { kind: "phase-enter", phaseId: "reading" }, facts())).toEqual([]);
  });

  it("단서 큐: 단서를 지정한 큐는 그 단서에만, 지정하지 않은 큐는 모든 단서에", () => {
    const s = scenario();
    expect(ids(cuesFor(s, { kind: "clue-acquired", clueId: "ev-01" }, facts()))).toEqual([
      "glass-sting",
    ]);
    expect(cuesFor(s, { kind: "clue-acquired", clueId: "ev-02" }, facts())).toEqual([]);
    expect(ids(cuesFor(s, { kind: "clue-revealed", clueId: "ev-09" }, facts()))).toEqual([
      "clue-reveal",
    ]);
  });

  it("추가 조건(when)을 만족해야 실행한다", () => {
    const s = scenario();
    const verdict = s.media.cues.find((c) => c.id === "verdict");
    if (verdict) verdict.when = { kind: "no-accused" };
    expect(ids(cuesFor(s, { kind: "vote-revealed" }, facts({ accusedId: "henry" })))).toEqual([
      "verdict-silence",
    ]);
    expect(ids(cuesFor(s, { kind: "vote-revealed" }, facts()))).toContain("verdict");
  });

  it("결말 큐는 그 결말에서만", () => {
    const s = scenario();
    expect(ids(cuesFor(s, { kind: "ending", endingId: "justice" }, facts()))).toEqual([
      "justice-theme",
    ]);
    expect(cuesFor(s, { kind: "ending", endingId: "wrong" }, facts())).toEqual([]);
  });

  it("남은 시간 큐는 페이즈 시작 후 (시간 - 남은 초) 뒤에 실행한다", () => {
    const s = scenario();
    expect(remainingCues(s, "vote", 180)).toEqual([
      { cue: expect.objectContaining({ id: "vote-clock" }), delayMs: 150_000 },
    ]);
    expect(remainingCues(s, "vote", 0)).toEqual([]);
  });

  it("받는 사람과 한 번만 실행 키", () => {
    const s = scenario();
    const sting = s.media.cues.find((c) => c.id === "glass-sting");
    const theme = s.media.cues.find((c) => c.id === "lobby-theme");
    if (!sting || !theme) throw new Error("큐 없음");
    expect(cueRecipients(sting, ["henry"])).toEqual(["henry"]);
    expect(cueRecipients(theme, ["henry"])).toBe("all");
    expect(onceKey(sting, "henry")).not.toBe(onceKey(sting, "clara"));
  });
});

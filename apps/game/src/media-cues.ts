import type { MediaCue, MediaTrigger, Scenario } from "@mm/scenario-schema";
import { evaluateCondition, type GameFacts } from "./game-logic.js";

/** 게임에서 일어난 일. 미디어 큐의 트리거와 맞춰 본다 */
export type MediaEvent =
  | { kind: "lobby" }
  | { kind: "phase-enter" | "phase-exit"; phaseId: string }
  | { kind: "clue-acquired" | "clue-revealed" | "clue-handed"; clueId: string }
  | { kind: "whisper-start" }
  | { kind: "vote-revealed" }
  | { kind: "ending"; endingId: string };

function matches(on: MediaTrigger, event: MediaEvent): boolean {
  if (on.kind !== event.kind) return false;
  switch (on.kind) {
    case "phase-enter":
    case "phase-exit":
      return "phaseId" in event && on.phaseId === event.phaseId;
    case "clue-acquired":
    case "clue-revealed":
    case "clue-handed":
      return !on.clueId || ("clueId" in event && on.clueId === event.clueId);
    case "ending":
      return "endingId" in event && on.endingId === event.endingId;
    default:
      return true;
  }
}

/** 이 일에 실행할 큐 (추가 조건까지 만족하는 것, 시나리오 순서) */
export function cuesFor(scenario: Scenario, event: MediaEvent, facts: GameFacts): MediaCue[] {
  return scenario.media.cues.filter(
    (cue) => matches(cue.on, event) && (!cue.when || evaluateCondition(cue.when, facts)),
  );
}

/** 페이즈 남은 시간 큐: 페이즈가 시작된 뒤 몇 ms 뒤에 실행할지 */
export function remainingCues(
  scenario: Scenario,
  phaseId: string,
  durationSec: number,
): { cue: MediaCue; delayMs: number }[] {
  if (durationSec <= 0) return [];
  return scenario.media.cues.flatMap((cue) =>
    cue.on.kind === "phase-remaining" && cue.on.phaseId === phaseId && cue.on.sec < durationSec
      ? [{ cue, delayMs: (durationSec - cue.on.sec) * 1000 }]
      : [],
  );
}

/** 큐를 받을 인물 id. "all"이면 모두 (인물이 없는 관전자 포함) */
export function cueRecipients(cue: MediaCue, actors: string[]): "all" | string[] {
  if (cue.audience === "all") return "all";
  if (cue.audience === "actor") return actors;
  return cue.audience.characterIds;
}

/** 한 번만 실행하는 큐의 실행 기록 키. 사람마다 받는 큐는 사람마다 한 번 */
export function onceKey(cue: MediaCue, characterId?: string): string {
  return characterId ? `${cue.id}:${characterId}` : cue.id;
}

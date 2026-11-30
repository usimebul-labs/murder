import type { ChatMessage, ServerMessages } from "@mm/game-protocol";
import type { ClueCategory, PhaseKind, PublicScenario } from "@mm/scenario-schema";
import type { PreloadProgress } from "@/lib/preload/scheduler";

/** 서버 GameState를 toJSON()한 모양 (게임 서버 state.ts와 맞춘다) */
export interface GameSnapshot {
  status: "lobby" | "playing" | "finished";
  scenarioTitle: string;
  preview: boolean;
  minPlayers: number;
  /** 모집 인원 */
  capacity: number;
  characters: CharacterInfo[];
  phases: PhaseInfo[];
  phaseIndex: number;
  phaseEndsAt: number;
  players: Record<string, PlayerInfo>;
  cards: Record<string, ClueCardInfo>;
  /** view 필드라서 이 플레이어가 볼 수 있는 단서가 생기기 전에는 없다 */
  clues?: Record<string, ClueInfo>;
  /** view 필드라서 내가 들어가 있거나 초대받은 밀담만 온다 */
  whispers?: Record<string, WhisperInfo>;
  turnOrder: string[];
  turnCharacterId: string;
  turnEndsAt: number;
  turnNumber: number;
  turnTotal: number;
  speakerOrder: string[];
  speakerCharacterId: string;
  speakerEndsAt: number;
  /** 한 사람의 발언 시간(초) */
  speakerSec: number;
  voteRound: number;
  runoffCandidates: string[];
  /** "none"이면 지목 실패 */
  accusedCharacterId: string;
  endingId: string;
  jury: Record<
    string,
    {
      characterId: string;
      objectiveId: string;
      prompt: string;
      yes: number;
      no: number;
      voters: string[];
    }
  >;
  result: string;
  /** 공개 큐로 튼 배경음 채널. key가 비면 멈춘 상태 */
  bgm?: MediaPlayInfo;
  ambience?: MediaPlayInfo;
  /** 페이즈 타이머를 멈춰 둔 영상. cueId가 비면 없음 */
  hold?: MediaHoldInfo;
}

export interface MediaPlayInfo {
  cueId: string;
  assetId: string;
  key: string;
  loop: boolean;
  volume: number;
  fadeMs: number;
  startedAt: number;
}

export interface MediaHoldInfo {
  cueId: string;
  assetId: string;
  key: string;
  posterKey: string;
  volume: number;
  display: string;
  skippable: boolean;
  durationSec: number;
  startedAt: number;
  doneCount: number;
}

export interface CharacterInfo {
  id: string;
  name: string;
  role: string;
  publicProfile: string;
  portraitKey: string;
  colorIndex: number;
}

export interface PhaseInfo {
  id: string;
  kind: PhaseKind;
  title: string;
  titleCard: string;
  durationSec: number;
  round: number;
  allowWhisper: boolean;
  /** 밀담 인원 상한 (본인 포함, 최대 3) */
  whisperMax: number;
  /** 밀담 한 번의 제한 시간(초). 0이면 페이즈가 끝날 때까지 */
  whisperSec: number;
  /** 한 사람이 이 페이즈에 열 수 있는 밀담 수. 0이면 제한 없음 */
  whisperPerPlayer: number;
  voiceEnabled: boolean;
}

export interface PlayerInfo {
  userId: string;
  nickname: string;
  characterId: string;
  /** 인물 선택 페이즈에서 지망한 인물 (겹칠 수 있다) */
  wishId: string;
  ready: boolean;
  done: boolean;
  connected: boolean;
  isHost: boolean;
  /** 테스트 방에서 빈 자리를 채운 AI 봇 */
  isBot: boolean;
  hasVoted: boolean;
  /** 열린 밀담에 들어가 있는지 (누구와인지는 비공개) */
  whispering: boolean;
  picksLeft: number;
  /** 이번 탐색 단계에 단서를 가져간 대상 ("place:장소 id" / "person:인물 id") */
  pickedTargets: string[];
}

export interface WhisperInfo {
  id: string;
  hostId: string;
  /** 들어와 있는 인물 id (초대를 보낸 사람 포함) */
  members: string[];
  /** 아직 답하지 않은 초대 */
  invited: string[];
  /** 0이면 아직 수락한 사람이 없다 */
  startedAt: number;
  /** 0이면 페이즈가 끝날 때까지 */
  endsAt: number;
}

export interface ClueCardInfo {
  id: string;
  code: string;
  category: ClueCategory;
  source: string;
  locationId: string;
  /** 인물 단서의 대상 인물 id. 장소 단서면 빈 문자열 */
  characterId: string;
  /** search = 단서 보드에서 줍는 단서, public = 공통 자료, auto = 자동 배포 */
  distribution: "search" | "public" | "auto";
  /** 탐색 단서는 수집된 라운드(보드 위면 0), 그 밖의 단서는 나온 라운드 */
  round: number;
  holderId: string;
  isPublic: boolean;
  sharedBy: string;
}

export interface ClueInfo {
  id: string;
  code: string;
  title: string;
  body: string;
  imageKey: string;
  category: ClueCategory;
  source: string;
}

export type Script = ServerMessages["character:script"];
export type { ChatMessage, PublicScenario };

/** 화면 컴포넌트가 공통으로 받는 값 */
export interface GameContext {
  roomId: string;
  sessionId: string;
  state: GameSnapshot;
  scenario: PublicScenario | null;
  script: Script | null;
  chat: ChatMessage[];
  me: PlayerInfo | undefined;
  myCharacterId: string;
  phase: PhaseInfo | undefined;
  send: <K extends keyof import("@mm/game-protocol").ClientMessages>(
    type: K,
    payload: import("@mm/game-protocol").ClientMessages[K],
  ) => void;
  /** 대기실에서 시작한 리소스 사전 캐싱 진행 상황 */
  assets: PreloadProgress | null;
  character: (id: string) => CharacterInfo | undefined;
  playerOf: (characterId: string) => PlayerInfo | undefined;
}

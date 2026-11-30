import { type AuthContext, type Client, Room } from "@colyseus/core";
import { StateView } from "@colyseus/schema";
import {
  type ChatMessage,
  type ClientMessages,
  type ClueView,
  type CreateRoomOptions,
  type ErrorCode,
  type GameResult,
  type JoinRoomOptions,
  MAX_ROOM_TITLE,
  normalizeRoomTags,
  type RoomListing,
  type ServerMessages,
} from "@mm/game-protocol";
import {
  type Clue,
  endingMediaAssets,
  type MediaCue,
  type Phase,
  type Scenario,
  toMediaAssetRef,
  toPublicScenario,
} from "@mm/scenario-schema";
import { type AuthUser, verifyToken } from "../auth.js";
import {
  BOT_ACTION_MS,
  BOT_STATEMENT,
  BOT_STATEMENT_MS,
  BOT_WHISPER_LINE,
  botJudgement,
  botKey,
  botNickname,
  botVoteTarget,
  pickRandom,
} from "../bots.js";
import {
  boardClues,
  canPick,
  canSee,
  castRoles,
  clueTarget,
  currentRound,
  type GameFacts,
  isUnlocked,
  pickEnding,
  renderEndingBody,
  scoreCharacter,
  shuffle,
  topVoted,
  turnSequence,
} from "../game-logic.js";
import { josa } from "../josa.js";
import { cueRecipients, cuesFor, type MediaEvent, onceKey, remainingCues } from "../media-cues.js";
import { createPhaseActor } from "../phase-machine.js";
import { createRoomCode } from "../room-code.js";
import { loadScenario } from "../scenario-loader.js";
import {
  CharacterInfo,
  ClueCard,
  ClueState,
  GameState,
  JuryItem,
  MediaHold,
  MediaPlay,
  PhaseInfo,
  Player,
  WhisperInfo,
} from "../state.js";
import { createVoiceToken, voiceEnabled } from "../voice.js";
import { WHISPER_INVITE_SEC, WhisperBook, type WhisperRecord, whisperLimits } from "../whisper.js";

type MysteryClient = Client<{ auth: AuthUser }>;
type Timer = { clear(): void };

const RECONNECT_SECONDS = 120;
const MAX_CHAT_LENGTH = 500;
const MAX_CHAT_LOG = 1000;
/** 탐색 한 차례의 제한 시간 (페이즈 시간을 차례 수로 나눠 이 범위로 자른다) */
const TURN_SEC_MIN = 15;
const TURN_SEC_MAX = 45;
/** 페이즈를 멈춘 영상: 영상 길이보다 이만큼 더 기다린다 (늦게 받은 사람) */
const HOLD_GRACE_SEC = 3;

export class MysteryRoom extends Room<{ state: GameState; client: MysteryClient }> {
  private scenario!: Scenario;
  private phase!: ReturnType<typeof createPhaseActor>;
  /** 캐릭터 id → 지금 가진 단서 id */
  private owned = new Map<string, Set<string>>();
  /** 캐릭터 id → 한 번이라도 가졌던 단서 id (자동 배포 중복 방지, clue-collected 판정) */
  private collected = new Map<string, Set<string>>();
  /** 캐릭터 id → 지목한 캐릭터 id (결말 전까지 비공개) */
  private votes = new Map<string, string>();
  /** 판정단 항목 키 → (판정한 캐릭터 id → 달성 여부) */
  private juryVotes = new Map<string, Map<string, boolean>>();
  private chatLog: ChatMessage[] = [];
  private castingDone = false;
  private turnSeq: string[] = [];
  private turnIndex = -1;
  private speakerIndex = -1;
  /** 모집 인원 (방을 만들 때 시나리오 최소~최대 인원 사이에서 고른다) */
  private capacity = 0;
  /** 대기실 목록에 보이는 방 정보 */
  private listing!: RoomListing;
  private phaseTimer?: Timer;
  private turnTimer?: Timer;
  private speakerTimer?: Timer;
  /** 테스트 방 봇의 다음 행동 (투표, 판정) */
  private botTimer?: Timer;
  /** 밀담 기록. 페이즈가 바뀌면 모두 끝난다 */
  private whispers = new WhisperBook(whisperLimits());
  /** 밀담 id → 그 밀담의 타이머 (제한 시간, 초대 만료, 봇 응답) */
  private whisperTimers = new Map<string, Timer[]>();
  /** 밀담 id → 지금 그 밀담 정보를 볼 수 있는 인물 id */
  private whisperViewers = new Map<string, Set<string>>();
  /** 한 번만 실행하는 미디어 큐 중 이미 실행한 것 (onceKey) */
  private firedCues = new Set<string>();
  /** 페이즈 남은 시간 큐 타이머 */
  private cueTimers: Timer[] = [];
  /** 페이즈를 멈춘 영상: 끝까지 기다리는 타이머와 다 본 참가자 */
  private holdTimer?: Timer;
  private holdDone = new Set<string>();

  static async onAuth(token: string, _options: unknown, _context: AuthContext) {
    return verifyToken(token);
  }

  async onCreate(options: CreateRoomOptions) {
    this.scenario = await loadScenario(options.scenarioVersionId);
    const meta = this.scenario.meta;
    const wanted = Number(options.maxPlayers) || meta.maxPlayers;
    this.capacity = Math.min(meta.maxPlayers, Math.max(meta.minPlayers, Math.round(wanted)));
    // 재접속 대기 중인 자리와 관전자를 위해 여유를 둔다. 플레이어 수는 onJoin에서 제한한다
    this.maxClients = this.capacity * 2;
    // 초대 코드(RAVEN-0427)를 방 id로 쓴다. 초대 링크와 코드 입장이 같은 값을 쓴다
    this.roomId = await createRoomCode();
    this.phase = createPhaseActor(this.scenario.phases.length);
    this.castingDone = !this.hasSelectPhase();

    const state = new GameState();
    state.scenarioTitle = this.scenario.meta.title;
    state.preview = !!options.preview;
    state.minPlayers = this.scenario.meta.minPlayers;
    state.capacity = this.capacity;
    for (const c of this.scenario.characters) {
      state.characters.push(
        new CharacterInfo({
          id: c.id,
          name: c.name,
          role: c.role,
          publicProfile: c.publicProfile,
          portraitKey: c.portraitKey ?? "",
          colorIndex: c.colorIndex,
        }),
      );
    }
    for (const p of this.scenario.phases) {
      state.phases.push(
        new PhaseInfo({
          id: p.id,
          kind: p.kind,
          title: p.title,
          titleCard: p.titleCard ?? "",
          durationSec: p.durationSec,
          round: "round" in p ? p.round : 0,
          allowWhisper: p.allowWhisper,
          ...(p.allowWhisper ? this.whisperPhaseInfo(p) : {}),
          voiceEnabled: p.voiceEnabled,
        }),
      );
    }
    this.setState(state);
    this.listing = {
      code: this.roomId,
      scenarioVersionId: options.scenarioVersionId,
      title:
        String(options.title ?? "")
          .trim()
          .slice(0, MAX_ROOM_TITLE) || meta.title,
      tags: normalizeRoomTags(options.tags),
      players: 0,
      maxPlayers: this.capacity,
      status: "waiting",
      test: !!options.preview,
    };
    this.fireMedia({ kind: "lobby" });
    await this.setMatchmaking({
      metadata: { ...this.listing, scenarioTitle: meta.title, preview: !!options.preview },
      private: options.visibility === "private",
    });
    this.registerMessages();
  }

  onJoin(client: MysteryClient, options: JoinRoomOptions = {}) {
    const auth = client.auth;
    if (!auth) throw new Error("인증 정보가 없습니다");
    client.view = new StateView();

    // 새로고침 등으로 끊겼던 같은 사용자는 원래 자리를 이어받는다
    const previous = [...this.state.players].find(
      ([, p]) => p.userId === auth.userId && !p.connected,
    );
    if (previous) {
      const [oldSessionId, player] = previous;
      this.state.players.delete(oldSessionId);
      player.connected = true;
      this.state.players.set(client.sessionId, player);
    } else {
      if (this.state.status !== "lobby") throw new Error("이미 시작된 사건입니다");
      if (this.state.players.size >= this.capacity) {
        throw new Error("방이 가득 찼습니다");
      }
      this.state.players.set(
        client.sessionId,
        new Player({
          userId: auth.userId,
          nickname: (options.nickname || auth.nickname).slice(0, 20),
          isHost: this.state.players.size === 0,
        }),
      );
    }

    this.sendTo(client, "scenario:public", toPublicScenario(this.scenario));
    this.restoreClient(client);
    void this.syncListing();
  }

  async onDrop(client: MysteryClient) {
    const player = this.state.players.get(client.sessionId);
    if (player) player.connected = false;
    if (player?.characterId && player.characterId === this.state.turnCharacterId) {
      this.clock.setTimeout(() => this.autoPick(), 3000);
    }
    await this.allowReconnection(client, RECONNECT_SECONDS);
  }

  onReconnect(client: MysteryClient) {
    const player = this.state.players.get(client.sessionId);
    if (player) player.connected = true;
    // 새로고침으로 다시 붙은 화면은 개별 메시지를 모두 잃었으니 다시 보낸다
    this.sendTo(client, "scenario:public", toPublicScenario(this.scenario));
    this.restoreClient(client);
  }

  onLeave(client: MysteryClient) {
    const player = this.state.players.get(client.sessionId);
    if (!player) return;
    if (this.state.status === "lobby") {
      this.state.players.delete(client.sessionId);
      void this.syncListing();
      if (player.isHost) {
        const next = this.state.players.values().next().value;
        if (next) next.isHost = true;
      }
    } else {
      player.connected = false;
      if (player.isHost) {
        const next = [...this.state.players.values()].find((p) => p.connected && !p.isBot);
        if (next) {
          player.isHost = false;
          next.isHost = true;
        }
      }
    }
  }

  onDispose() {
    this.clearTimers();
    for (const id of [...this.whisperTimers.keys()]) this.dropWhisper(id);
    this.phase.stop();
    // TODO: 게임 기록(games, game_participants, game_chat_logs)을 DB에 저장
  }

  /* ───────── 메시지 처리 ───────── */

  private handle<K extends keyof ClientMessages>(
    type: K,
    handler: (
      client: MysteryClient,
      msg: ClientMessages[K],
      player: Player,
    ) => void | Promise<void>,
  ) {
    this.onMessage(type, async (client: MysteryClient, msg: ClientMessages[K]) => {
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      await handler(client, msg ?? ({} as ClientMessages[K]), player);
    });
  }

  private sendTo<K extends keyof ServerMessages>(
    client: MysteryClient,
    type: K,
    msg: ServerMessages[K],
  ) {
    client.send(type, msg);
  }

  private fail(client: MysteryClient, code: ErrorCode, message: string) {
    this.sendTo(client, "error", { code, message });
  }

  private registerMessages() {
    this.handle("character:select", (client, { characterId }, player) => {
      const casting = this.currentPhase()?.kind === "character-select" && !this.castingDone;
      const lobbyPick = this.state.status === "lobby" && !this.hasSelectPhase();
      if (!casting && !lobbyPick)
        return this.fail(client, "not-allowed-in-phase", "지금은 인물을 고를 수 없습니다");
      if (characterId !== "" && !this.scenario.characters.some((c) => c.id === characterId))
        return this.fail(client, "invalid-message", "없는 인물입니다");
      if (casting) {
        // 지망은 겹쳐도 된다. 페이즈가 끝날 때 추첨으로 정한다
        player.wishId = characterId;
        player.done = false;
        return;
      }
      if (characterId === "") {
        player.characterId = "";
        player.ready = false;
        return;
      }
      const taken = [...this.state.players.values()].some(
        (p) => p !== player && p.characterId === characterId,
      );
      if (taken) return this.fail(client, "character-taken", "다른 참가자가 고른 인물입니다");
      player.characterId = characterId;
      player.ready = false;
    });

    this.handle("player:ready", (_client, { ready }, player) => {
      if (this.state.status !== "lobby") return;
      if (!this.hasSelectPhase() && !player.characterId) return;
      player.ready = !!ready;
    });

    this.handle("player:done", (client, { done }, player) => {
      const phase = this.currentPhase();
      if (!phase) return;
      if (phase.kind === "final-statements") {
        if (player.characterId && player.characterId === this.state.speakerCharacterId) {
          this.nextSpeaker();
        }
        return;
      }
      if (phase.kind === "investigation" || phase.kind === "vote") {
        return this.fail(client, "not-allowed-in-phase", "이 단계에서는 쓸 수 없습니다");
      }
      player.done = !!done;
      this.checkAllDone();
    });

    this.handle("phase:advance", (client, _msg, player) => {
      if (!player.isHost) return this.fail(client, "not-host", "방장만 진행할 수 있습니다");
      if (this.state.status === "finished") return;
      if (this.state.status === "lobby") {
        const problem = this.startProblem();
        if (problem) return this.fail(client, "not-allowed-in-phase", problem);
        if (this.state.preview) this.fillWithBots();
        this.state.status = "playing";
        void this.syncListing();
        this.phase.send({ type: "START" });
        if (this.castingDone) this.sendScripts();
        this.syncPhase();
        return;
      }
      if (this.currentPhase()?.kind === "vote" && !this.state.accusedCharacterId) {
        this.resolveVote(true);
        return;
      }
      this.advancePhase();
    });

    this.handle("chat:send", (client, { channel, text }, player) => {
      const clean = String(text ?? "")
        .trim()
        .slice(0, MAX_CHAT_LENGTH);
      if (!clean) return;
      const message: ChatMessage = {
        id: `${Date.now()}-${client.sessionId}`,
        channel,
        fromSessionId: client.sessionId,
        characterId: player.characterId || null,
        text: clean,
        sentAt: Date.now(),
      };
      if (channel === "all") {
        this.pushChat(message);
        this.broadcast("chat:message", message);
        return;
      }
      if (!this.currentPhase()?.allowWhisper) {
        return this.fail(client, "not-allowed-in-phase", "지금은 밀담할 수 없습니다");
      }
      const whisper = this.whispers.whispers.get(channel.slice("whisper:".length));
      if (!player.characterId || !whisper?.members.includes(player.characterId)) {
        return this.fail(client, "invalid-message", "들어가 있지 않은 밀담입니다");
      }
      if (whisper.startedAt === 0) {
        return this.fail(client, "not-allowed-in-phase", "상대가 수락하면 대화할 수 있습니다");
      }
      this.sendWhisper(whisper, { ...message, whisperMembers: [...whisper.members] });
    });

    this.handle("whisper:invite", (client, { characterIds, whisperId }, player) => {
      if (!this.currentPhase()?.allowWhisper) {
        return this.fail(client, "not-allowed-in-phase", "지금은 밀담할 수 없습니다");
      }
      if (!player.characterId) return;
      const result = this.whispers.invite(
        player.characterId,
        Array.isArray(characterIds) ? characterIds.map(String) : [],
        this.assignedCharacterIds(),
        whisperId ? String(whisperId) : undefined,
      );
      if (!result.ok) return this.fail(client, "invalid-message", result.error);
      const { whisper, added } = result.value;
      for (const id of added) this.onInvited(whisper, player.characterId, id);
      this.syncWhisper(whisper);
    });

    this.handle("whisper:respond", (client, { whisperId, accept }, player) => {
      if (!this.currentPhase()?.allowWhisper) {
        return this.fail(client, "not-allowed-in-phase", "지금은 밀담할 수 없습니다");
      }
      if (!player.characterId) return;
      const error = this.respondWhisper(player.characterId, String(whisperId), !!accept);
      if (error) this.fail(client, "invalid-message", error);
    });

    this.handle("whisper:leave", (client, { whisperId }, player) => {
      if (!player.characterId) return;
      const result = this.whispers.leave(player.characterId, String(whisperId));
      if (!result.ok) return this.fail(client, "invalid-message", result.error);
      this.afterLeave(player.characterId, result.value.whisper, result.value.ended);
    });

    this.handle("clue:pick", (client, { clueId }, player) => {
      if (this.currentPhase()?.kind !== "investigation") {
        return this.fail(client, "not-allowed-in-phase", "탐색 시간이 아닙니다");
      }
      if (!player.characterId || player.characterId !== this.state.turnCharacterId) {
        return this.fail(client, "not-your-turn", "아직 당신의 차례가 아닙니다");
      }
      const clue = this.availableFor(player.characterId).find((c) => c.id === clueId);
      if (!clue) return this.fail(client, "invalid-message", "가져갈 수 없는 단서입니다");
      this.pick(player.characterId, clue);
    });

    this.handle("clue:share", (client, { clueId }, player) => {
      const kind = this.currentPhase()?.kind;
      const phase = this.currentPhase();
      const allowed =
        (phase?.kind === "discussion" && phase.allowReveal) || kind === "final-statements";
      if (!allowed) return this.fail(client, "not-allowed-in-phase", "지금은 공개할 수 없습니다");
      if (!this.owned.get(player.characterId)?.has(clueId)) return;
      const card = this.state.cards.get(clueId);
      if (!card || card.isPublic) return;
      card.isPublic = true;
      card.sharedBy = player.characterId;
      const entry = this.clueState(clueId);
      for (const c of this.clients) c.view?.add(entry);
      this.announce(
        `${josa(this.characterName(player.characterId), "이/가")} 단서를 공개했습니다 — ${card.code} · ${entry.title}`,
      );
      this.fireMedia({ kind: "clue-revealed", clueId });
      this.distribute();
    });

    this.handle("clue:give", (client, { clueId, toCharacterId }, player) => {
      const phase = this.currentPhase();
      if (phase?.kind !== "discussion" || !phase.allowHandOver) {
        return this.fail(client, "not-allowed-in-phase", "지금은 단서를 건넬 수 없습니다");
      }
      const from = player.characterId;
      if (!from || !this.owned.get(from)?.has(clueId)) return;
      if (toCharacterId === from || !this.assignedCharacterIds().includes(toCharacterId)) {
        return this.fail(client, "invalid-message", "건넬 수 없는 상대입니다");
      }
      const card = this.state.cards.get(clueId);
      const clue = this.clueById(clueId);
      if (!card || !clue) return;
      this.owned.get(from)?.delete(clueId);
      card.holderId = toCharacterId;
      if (!card.isPublic) client.view?.remove(this.clueState(clueId));
      this.giveClue(toCharacterId, clue, "given");
      this.announce(
        `${josa(this.characterName(from), "이/가")} ${this.characterName(toCharacterId)}에게 단서 ${josa(card.code, "을/를")} 건넸습니다`,
      );
      this.distribute();
    });

    this.handle("vote:cast", (client, { suspectCharacterId }, player) => {
      const phase = this.currentPhase();
      if (phase?.kind !== "vote") {
        return this.fail(client, "not-allowed-in-phase", "투표 시간이 아닙니다");
      }
      if (!player.characterId) return;
      if (this.state.accusedCharacterId || this.votes.has(player.characterId)) {
        return this.fail(client, "invalid-message", "이미 지목을 확정했습니다");
      }
      const candidates = this.voteCandidates();
      if (!candidates.includes(suspectCharacterId)) {
        return this.fail(client, "invalid-message", "지목할 수 없는 인물입니다");
      }
      if (!phase.allowSelfVote && suspectCharacterId === player.characterId) {
        return this.fail(client, "invalid-message", "자기 자신은 지목할 수 없습니다");
      }
      this.castVote(player, suspectCharacterId);
    });

    this.handle("jury:vote", (client, { characterId, objectiveId, achieved }, player) => {
      if (this.currentPhase()?.kind !== "objectives-review") {
        return this.fail(client, "not-allowed-in-phase", "목표 결산 중에만 판정할 수 있습니다");
      }
      this.castJury(player.characterId, `${characterId}:${objectiveId}`, !!achieved);
      this.computeResult();
    });

    this.handle("media:done", (client, { cueId }) => {
      if (!this.state.hold.cueId || this.state.hold.cueId !== cueId) return;
      this.holdDone.add(client.sessionId);
      this.state.hold.doneCount = this.holdDone.size;
      const watching = [...this.state.players].filter(([, p]) => p.connected && !p.isBot);
      if (watching.every(([sessionId]) => this.holdDone.has(sessionId))) this.releaseHold();
    });

    this.handle("voice:token", async (client, _msg, player) => {
      if (!voiceEnabled())
        return this.fail(client, "invalid-message", "음성 서버가 설정되지 않았습니다");
      const phase = this.currentPhase();
      this.sendTo(
        client,
        "voice:token",
        await createVoiceToken({
          roomName: `${this.roomId}-all`,
          identity: client.sessionId,
          name: player.nickname,
          canPublish: phase ? phase.voiceEnabled : true,
        }),
      );
    });
  }

  /** 대기실 목록의 인원·상태를 지금 방 상태에 맞춘다 */
  private async syncListing() {
    const next: RoomListing = {
      ...this.listing,
      players: this.state.players.size,
      status: this.state.status === "lobby" ? "waiting" : "playing",
    };
    if (next.players === this.listing.players && next.status === this.listing.status) return;
    this.listing = next;
    await this.setMetadata({ ...this.metadata, ...next });
  }

  /* ───────── 페이즈 진행 ───────── */

  private currentPhase(): Phase | undefined {
    return this.state.phaseIndex >= 0 ? this.scenario.phases[this.state.phaseIndex] : undefined;
  }

  private hasSelectPhase() {
    return this.scenario.phases.some((p) => p.kind === "character-select");
  }

  private startProblem(): string | null {
    const players = [...this.state.players.values()];
    if (!this.state.preview && players.length < this.scenario.meta.minPlayers) {
      return `${this.scenario.meta.minPlayers}명이 모여야 시작할 수 있습니다`;
    }
    if (!players.every((p) => p.ready)) return "모든 참가자가 준비해야 시작할 수 있습니다";
    if (!this.hasSelectPhase() && !players.every((p) => p.characterId)) {
      return "모든 참가자가 인물을 골라야 시작할 수 있습니다";
    }
    return null;
  }

  private advancePhase() {
    this.onExitPhase();
    this.phase.send({ type: "ADVANCE" });
    this.syncPhase();
  }

  private onExitPhase() {
    const phase = this.currentPhase();
    if (phase?.kind === "character-select") this.finishCasting();
    if (phase) this.fireMedia({ kind: "phase-exit", phaseId: phase.id });
  }

  private syncPhase() {
    this.clearTimers();
    const snapshot = this.phase.getSnapshot();
    if (snapshot.status === "done") {
      this.state.status = "finished";
      this.state.phaseEndsAt = 0;
      this.computeResult(true);
      this.announce("사건이 종결되었습니다");
      return;
    }
    this.state.phaseIndex = snapshot.context.phaseIndex;
    const phase = this.currentPhase();
    if (!phase) return;

    this.resetWhispers(phase);
    // 봇은 숙지·확정할 것이 없으니 늘 마친 상태로 둔다
    for (const p of this.state.players.values()) p.done = p.isBot;
    this.state.turnCharacterId = "";
    this.state.speakerCharacterId = "";
    this.state.phaseEndsAt = 0;

    this.announce(`${josa(phase.title, "을/를")} 시작합니다`);
    this.distribute();

    switch (phase.kind) {
      case "vote":
        this.votes.clear();
        this.state.voteRound = 1;
        this.state.runoffCandidates.clear();
        this.state.accusedCharacterId = "";
        for (const p of this.state.players.values()) p.hasVoted = false;
        break;
      case "objectives-review":
        this.openJury();
        this.computeResult();
        break;
      case "ending":
        this.computeResult(true);
        break;
    }

    // 오프닝 영상처럼 페이즈를 멈추는 영상이 있으면 다 보거나 끝날 때까지 타이머를 미룬다
    const held = this.startHold(phase);
    this.fireMedia({ kind: "phase-enter", phaseId: phase.id });
    if (phase.kind === "ending") this.fireMedia({ kind: "ending", endingId: this.state.endingId });
    if (!held) this.startPhaseClock(phase);

    this.broadcast("phase:changed", {
      phaseId: phase.id,
      kind: phase.kind,
      endsAt: this.state.phaseEndsAt || null,
    });
  }

  /** 페이즈 타이머와 진행(탐색 차례, 진술 순서, 봇)을 시작한다 */
  private startPhaseClock(phase: Phase) {
    this.state.phaseEndsAt = phase.durationSec > 0 ? Date.now() + phase.durationSec * 1000 : 0;
    if (phase.durationSec > 0) {
      this.phaseTimer = this.clock.setTimeout(
        () => this.onPhaseTimeout(),
        phase.durationSec * 1000,
      );
    }
    for (const { cue, delayMs } of remainingCues(this.scenario, phase.id, phase.durationSec)) {
      this.cueTimers.push(this.clock.setTimeout(() => this.runCue(cue, []), delayMs));
    }

    switch (phase.kind) {
      case "investigation":
        this.startTurns(phase);
        break;
      case "final-statements":
        this.startStatements(phase);
        break;
      case "vote":
        this.scheduleBots(() => this.botsVote());
        break;
      case "objectives-review":
        this.scheduleBots(() => this.botsJudge());
        break;
    }
  }

  private onPhaseTimeout() {
    if (this.currentPhase()?.kind === "vote" && !this.state.accusedCharacterId) {
      this.resolveVote(false, true);
      return;
    }
    this.advancePhase();
  }

  /** 전원이 할 일을 마치면 타이머 전에 넘어간다 */
  private checkAllDone() {
    const phase = this.currentPhase();
    if (!phase) return;
    const endEarly = phase.endEarlyWhenAllDone || phase.kind === "character-select";
    if (!endEarly) return;
    const active = [...this.state.players.values()].filter((p) => p.connected);
    if (active.length > 0 && active.every((p) => p.done)) this.advancePhase();
  }

  private clearTimers() {
    this.phaseTimer?.clear();
    this.turnTimer?.clear();
    this.speakerTimer?.clear();
    this.botTimer?.clear();
    this.phaseTimer = this.turnTimer = this.speakerTimer = this.botTimer = undefined;
    for (const timer of this.cueTimers) timer.clear();
    this.cueTimers = [];
    this.clearHold();
  }

  /* ───────── 미디어 큐 ───────── */

  /** 일어난 일에 맞는 큐를 실행한다. actors = 그 일을 일으킨 인물 */
  private fireMedia(event: MediaEvent, actors: string[] = []) {
    for (const cue of cuesFor(this.scenario, event, this.mediaFacts())) {
      if (cue.action.kind === "video" && cue.action.holdPhase) continue; // startHold가 맡는다
      this.runCue(cue, actors);
    }
  }

  private mediaFacts(): GameFacts {
    const accused = this.state.accusedCharacterId;
    return { ...this.facts(), accusedId: accused && accused !== "none" ? accused : null };
  }

  private mediaAsset(assetId: string) {
    return this.scenario.media.assets.find((a) => a.id === assetId);
  }

  private runCue(cue: MediaCue, actors: string[]) {
    const action = cue.action;
    // 배경음은 상태로 동기화한다 (모두에게, 재접속해도 이어서)
    if (action.kind === "bgm" || action.kind === "ambience" || action.kind.endsWith("-stop")) {
      if (cue.once && this.firedCues.has(onceKey(cue))) return;
      this.firedCues.add(onceKey(cue));
      const channel = action.kind.startsWith("bgm") ? "bgm" : "ambience";
      const asset = "assetId" in action ? this.mediaAsset(action.assetId) : undefined;
      this.state[channel] = new MediaPlay({
        cueId: cue.id,
        assetId: asset?.id ?? "",
        key: asset?.key ?? "",
        loop: asset?.loop ?? true,
        volume: asset?.volume ?? 1,
        fadeMs: "fadeMs" in action ? (action.fadeMs ?? 1500) : 1500,
        startedAt: Date.now(),
      });
      return;
    }
    if (action.kind !== "sfx" && action.kind !== "video") return;
    const asset = this.mediaAsset(action.assetId);
    if (!asset) return;
    const message =
      action.kind === "sfx"
        ? {
            cueId: cue.id,
            kind: "sfx" as const,
            asset: toMediaAssetRef(asset),
            startedAt: Date.now(),
          }
        : {
            cueId: cue.id,
            kind: "video" as const,
            asset: toMediaAssetRef(asset),
            display: action.display,
            skippable: action.skippable,
            startedAt: Date.now(),
          };
    const recipients = cueRecipients(cue, actors);
    if (recipients === "all") {
      if (cue.once && this.firedCues.has(onceKey(cue))) return;
      this.firedCues.add(onceKey(cue));
      for (const client of this.clients) this.sendTo(client, "media:cue", message);
      return;
    }
    for (const characterId of recipients) {
      const key = onceKey(cue, characterId);
      if (cue.once && this.firedCues.has(key)) continue;
      const client = this.clientByCharacter(characterId);
      if (!client) continue;
      this.firedCues.add(key);
      this.sendTo(client, "media:cue", message);
    }
  }

  /** 페이즈를 멈추는 영상을 건다. 걸었으면 true */
  private startHold(phase: Phase): boolean {
    const cue = cuesFor(
      this.scenario,
      { kind: "phase-enter", phaseId: phase.id },
      this.mediaFacts(),
    ).find(
      (c) => c.action.kind === "video" && c.action.holdPhase && !this.firedCues.has(onceKey(c)),
    );
    if (cue?.action.kind !== "video") return false;
    const asset = this.mediaAsset(cue.action.assetId);
    if (!asset?.durationSec) return false;
    if (cue.once) this.firedCues.add(onceKey(cue));
    this.holdDone.clear();
    this.state.hold = new MediaHold({
      cueId: cue.id,
      assetId: asset.id,
      key: asset.key,
      posterKey: asset.posterKey ?? "",
      volume: asset.volume,
      display: cue.action.display,
      skippable: cue.action.skippable,
      durationSec: asset.durationSec,
      startedAt: Date.now(),
    });
    // 늦게 받는 사람을 위해 조금 더 기다린다
    this.holdTimer = this.clock.setTimeout(
      () => this.releaseHold(),
      (asset.durationSec + HOLD_GRACE_SEC) * 1000,
    );
    return true;
  }

  /** 멈춘 영상이 끝났다: 페이즈 타이머를 시작한다 */
  private releaseHold() {
    if (!this.state.hold.cueId) return;
    this.clearHold();
    const phase = this.currentPhase();
    if (phase) this.startPhaseClock(phase);
  }

  private clearHold() {
    this.holdTimer?.clear();
    this.holdTimer = undefined;
    this.holdDone.clear();
    if (this.state.hold.cueId) this.state.hold = new MediaHold();
  }

  /* ───────── 캐릭터 배정 ───────── */

  /**
   * 지망을 모아 인물을 배정하고 비밀 문서를 보낸다.
   * 여러 명이 지망한 인물은 추첨하고, 떨어졌거나 지망하지 않은 참가자는 남은 인물에 무작위로 배정한다.
   */
  private finishCasting() {
    if (this.castingDone) return;
    const entries = [...this.state.players.entries()];
    const { assigned, lotteries } = castRoles(
      this.scenario.characters.map((c) => c.id),
      entries.map(([key, p]) => ({ key, wish: p.wishId })),
    );
    for (const [key, p] of entries) {
      p.characterId = assigned.get(key) ?? "";
      p.wishId = "";
    }
    for (const lot of lotteries) {
      const name = this.characterName(lot.characterId);
      const winner = this.state.players.get(lot.winner)?.nickname ?? "";
      this.announce(
        `${josa(name, "을/를")} ${lot.wishers.length}명이 지망해 추첨했습니다 — ${winner} 님이 맡습니다`,
      );
    }
    this.castingDone = true;
    this.sendScripts();
    this.distribute();
  }

  private sendScripts() {
    for (const client of this.clients) this.sendScript(client);
  }

  private sendScript(client: MysteryClient) {
    const characterId = this.state.players.get(client.sessionId)?.characterId;
    const character = this.scenario.characters.find((c) => c.id === characterId);
    if (!character || !this.castingDone) return;
    this.sendTo(client, "character:script", {
      characterId: character.id,
      script: character.script,
      objectives: character.objectives.map((o) => ({
        id: o.id,
        kind: o.kind,
        text: o.text,
        points: o.points,
        judge: o.judge.kind,
      })),
      isCulprit: character.isCulprit,
    });
  }

  /** 입장·재입장한 클라이언트에게 볼 수 있는 단서, 비밀 문서, 대화 기록을 다시 준다 */
  private restoreClient(client: MysteryClient) {
    const characterId = this.state.players.get(client.sessionId)?.characterId ?? "";
    for (const card of this.state.cards.values()) {
      if (card.isPublic || (characterId && this.owned.get(characterId)?.has(card.id))) {
        client.view?.add(this.clueState(card.id));
      }
    }
    if (characterId) {
      for (const w of this.whispers.involving(characterId)) {
        const entry = this.state.whispers.get(w.id);
        if (entry) client.view?.add(entry);
      }
    }
    this.sendScript(client);
    this.sendTo(
      client,
      "chat:history",
      this.chatLog.filter(
        (m) =>
          m.channel === "all" ||
          m.channel === "gm" ||
          (!!characterId && !!m.whisperMembers?.includes(characterId)),
      ),
    );
  }

  /* ───────── 단서 ───────── */

  private clueById(id: string) {
    return this.scenario.clues.find((c) => c.id === id);
  }

  private clueState(id: string): ClueState {
    let entry = this.state.clues.get(id);
    if (!entry) {
      const clue = this.clueById(id);
      entry = new ClueState({
        id,
        code: clue?.code ?? "",
        title: clue?.title ?? "",
        body: clue?.body ?? "",
        imageKey: clue?.imageKey ?? "",
        category: clue?.category ?? "physical",
        source: clue?.source ?? "",
      });
      this.state.clues.set(id, entry);
    }
    return entry;
  }

  private ensureCard(clue: Clue): ClueCard {
    let card = this.state.cards.get(clue.id);
    if (!card) {
      card = new ClueCard({
        id: clue.id,
        code: clue.code,
        category: clue.category,
        source: clue.source,
        locationId: clue.locationId ?? "",
        distribution: clue.distribution,
        // 탐색 단서는 수집될 때 그 라운드를 적는다
        round:
          clue.distribution === "search"
            ? 0
            : Math.max(1, currentRound(this.scenario, this.state.phaseIndex)),
      });
      card.characterId = clue.characterId ?? "";
      this.state.cards.set(clue.id, card);
    }
    return card;
  }

  private giveClue(characterId: string, clue: Clue, from: "search" | "auto" | "given") {
    const set = (map: Map<string, Set<string>>) => {
      const s = map.get(characterId) ?? new Set<string>();
      map.set(characterId, s);
      return s;
    };
    set(this.owned).add(clue.id);
    set(this.collected).add(clue.id);
    const card = this.ensureCard(clue);
    card.holderId = characterId;
    const entry = this.clueState(clue.id);
    const client = this.clientByCharacter(characterId);
    if (client) {
      client.view?.add(entry);
      this.sendTo(client, "clue:acquired", { clue: toClueView(clue), from });
    }
    this.fireMedia({ kind: from === "given" ? "clue-handed" : "clue-acquired", clueId: clue.id }, [
      characterId,
    ]);
  }

  /**
   * 해금된 공통 자료를 공개하고, 자동 배포 단서를 대상에게 주고, 새로 열린 탐색 단서를 보드에 올린다.
   * 단서가 오갈 때마다 부른다. 연쇄 해금이 끝날 때까지 반복한다.
   */
  private distribute() {
    if (this.state.status !== "playing") return;
    for (let guard = 0; guard < 20; guard++) {
      let changed = false;
      const facts = this.facts();
      for (const clue of this.scenario.clues) {
        if (clue.distribution === "search" || !isUnlocked(clue, facts)) continue;
        if (clue.distribution === "public") {
          const card = this.ensureCard(clue);
          if (card.isPublic) continue;
          card.isPublic = true;
          const entry = this.clueState(clue.id);
          for (const c of this.clients) {
            c.view?.add(entry);
            this.sendTo(c, "clue:acquired", { clue: toClueView(clue), from: "public" });
          }
          this.announce(`공통 자료가 공개되었습니다 — ${clue.code} · ${clue.title}`);
          this.fireMedia({ kind: "clue-revealed", clueId: clue.id });
          changed = true;
        } else if (this.castingDone) {
          for (const characterId of this.assignedCharacterIds()) {
            if (this.collected.get(characterId)?.has(clue.id) || !canSee(clue, characterId)) {
              continue;
            }
            this.giveClue(characterId, clue, "auto");
            changed = true;
          }
        }
      }
      for (const clue of boardClues(this.scenario)) {
        if (!this.state.cards.has(clue.id)) {
          this.ensureCard(clue);
          changed = true;
        }
      }
      if (!changed) return;
    }
  }

  /** 이 캐릭터가 지금 보드에서 가져갈 수 있는 단서 (자기 인물 단서, 이번 단계에 이미 조사한 대상 제외) */
  private availableFor(characterId: string): Clue[] {
    const picked = new Set(this.playerByCharacter(characterId)?.pickedTargets ?? []);
    return boardClues(this.scenario).filter((c) => {
      const card = this.state.cards.get(c.id);
      return (
        (!card || (!card.holderId && !card.isPublic)) &&
        canSee(c, characterId) &&
        canPick(c, characterId, picked)
      );
    });
  }

  /* ───────── 탐색 차례 ───────── */

  private startTurns(phase: Extract<Phase, { kind: "investigation" }>) {
    const seats = this.assignedCharacterIds();
    const order = phase.turnOrder === "free" ? "seat" : phase.turnOrder;
    this.turnSeq = turnSequence(seats, phase.round, phase.pointsPerPlayer, order);
    this.turnIndex = -1;
    this.state.turnOrder.clear();
    for (const id of this.turnSeq) this.state.turnOrder.push(id);
    this.state.turnTotal = this.turnSeq.length;
    for (const p of this.state.players.values()) {
      p.picksLeft = p.characterId ? phase.pointsPerPlayer : 0;
      p.pickedTargets.clear();
    }
    this.nextTurn();
  }

  private turnSeconds() {
    const phase = this.currentPhase();
    const total = Math.max(1, this.turnSeq.length);
    const share = phase ? Math.floor((phase.durationSec * 0.9) / total) : TURN_SEC_MAX;
    return Math.min(TURN_SEC_MAX, Math.max(TURN_SEC_MIN, share || TURN_SEC_MAX));
  }

  private nextTurn(): void {
    this.turnTimer?.clear();
    this.turnIndex += 1;
    const characterId = this.turnSeq[this.turnIndex];
    const rest = this.turnSeq.slice(this.turnIndex);
    if (!characterId || !rest.some((id) => this.availableFor(id).length > 0)) {
      // 모두 다 주웠거나, 남은 차례에 아무도 주울 단서가 없다
      this.state.turnCharacterId = "";
      this.state.turnEndsAt = 0;
      this.state.turnNumber = this.turnSeq.length;
      for (const p of this.state.players.values()) {
        p.done = true;
        p.picksLeft = 0;
      }
      this.announce("이번 라운드의 수집이 끝났습니다");
      if (this.currentPhase()?.endEarlyWhenAllDone) {
        this.turnTimer = this.clock.setTimeout(() => this.advancePhase(), 4000);
      }
      return;
    }
    if (this.availableFor(characterId).length === 0) {
      // 수집할 수 있는 단서가 없으면 수집하지 않고 차례를 넘긴다
      const player = this.playerByCharacter(characterId);
      if (player && player.picksLeft > 0) player.picksLeft -= 1;
      this.state.turnNumber = this.turnIndex + 1;
      this.announce(
        `${josa(this.characterName(characterId), "은/는")} 수집할 수 있는 단서가 없어 차례를 넘깁니다`,
      );
      this.nextTurn();
      return;
    }
    const seconds = this.turnSeconds();
    this.state.turnCharacterId = characterId;
    this.state.turnNumber = this.turnIndex + 1;
    this.state.turnEndsAt = Date.now() + seconds * 1000;
    const player = this.playerByCharacter(characterId);
    const delay = player?.isBot ? BOT_ACTION_MS : player?.connected ? seconds * 1000 : 3000;
    this.turnTimer = this.clock.setTimeout(() => this.autoPick(), delay);
  }

  /** 시간이 지나거나 자리를 비우면 무작위로 한 장 줍는다 */
  private autoPick() {
    const characterId = this.state.turnCharacterId;
    if (!characterId || this.currentPhase()?.kind !== "investigation") return;
    const clue = pickRandom(this.availableFor(characterId));
    const bot = !!this.playerByCharacter(characterId)?.isBot;
    if (clue) this.pick(characterId, clue, !bot);
    else this.nextTurn();
  }

  private pick(characterId: string, clue: Clue, auto = false) {
    this.giveClue(characterId, clue, "search");
    this.ensureCard(clue).round = Math.max(1, currentRound(this.scenario, this.state.phaseIndex));
    const player = this.playerByCharacter(characterId);
    if (player && player.picksLeft > 0) player.picksLeft -= 1;
    player?.pickedTargets.push(clueTarget(clue));
    const place = this.scenario.locations.find((l) => l.id === clue.locationId)?.name;
    const where = place
      ? `${place}에서 `
      : clue.characterId
        ? `${this.characterName(clue.characterId)}에 대한 단서 중 `
        : "";
    this.announce(
      `${josa(this.characterName(characterId), "이/가")} ${where}${josa(clue.code, "을/를")} ${auto ? "무작위로 " : ""}수집했습니다`,
    );
    this.distribute();
    this.nextTurn();
  }

  /* ───────── 최후 진술 ───────── */

  private startStatements(phase: Extract<Phase, { kind: "final-statements" }>) {
    const seats = this.assignedCharacterIds();
    const order = phase.order === "random" ? shuffle(seats) : seats;
    this.state.speakerOrder.clear();
    for (const id of order) this.state.speakerOrder.push(id);
    this.speakerIndex = -1;
    this.nextSpeaker();
  }

  private nextSpeaker() {
    const phase = this.currentPhase();
    if (phase?.kind !== "final-statements") return;
    this.speakerTimer?.clear();
    const previous = this.playerByCharacter(this.state.speakerCharacterId);
    if (previous) previous.done = true;
    this.speakerIndex += 1;
    const characterId = this.state.speakerOrder[this.speakerIndex];
    if (!characterId) {
      this.state.speakerCharacterId = "";
      this.state.speakerEndsAt = 0;
      this.announce("모든 진술이 끝났습니다. 곧 투표가 시작됩니다");
      this.speakerTimer = this.clock.setTimeout(() => this.advancePhase(), 4000);
      return;
    }
    const bot = !!this.playerByCharacter(characterId)?.isBot;
    const ms = bot ? BOT_STATEMENT_MS : phase.perPlayerSec * 1000;
    this.state.speakerCharacterId = characterId;
    this.state.speakerSec = Math.round(ms / 1000);
    this.state.speakerEndsAt = Date.now() + ms;
    if (bot) this.botSay(characterId, BOT_STATEMENT);
    this.speakerTimer = this.clock.setTimeout(() => this.nextSpeaker(), ms);
  }

  /* ───────── 투표 ───────── */

  private voteCandidates(): string[] {
    return this.state.runoffCandidates.length > 0
      ? [...this.state.runoffCandidates]
      : this.scenario.characters.map((c) => c.id);
  }

  /** 개표. 동표면 결선 투표(한 번), 그래도 동표면 미지목으로 끝낸다 */
  private resolveVote(force: boolean, timedOut = false) {
    const phase = this.currentPhase();
    if (phase?.kind !== "vote" || this.state.accusedCharacterId) return;
    const top = topVoted(this.votes.values());
    if (top.length > 1 && !force && phase.runoffSec > 0 && this.state.voteRound === 1) {
      this.state.voteRound = 2;
      this.state.runoffCandidates.clear();
      for (const id of top) this.state.runoffCandidates.push(id);
      this.votes.clear();
      for (const p of this.state.players.values()) p.hasVoted = false;
      this.phaseTimer?.clear();
      this.state.phaseEndsAt = Date.now() + phase.runoffSec * 1000;
      this.phaseTimer = this.clock.setTimeout(() => this.onPhaseTimeout(), phase.runoffSec * 1000);
      this.announce(
        `동표입니다. ${top.map((id) => this.characterName(id)).join(", ")} 중에서 결선 투표를 하십시오`,
      );
      this.scheduleBots(() => this.botsVote());
      return;
    }
    const accused = top.length === 1 ? top[0] : null;
    this.state.accusedCharacterId = accused ?? "none";
    this.fireMedia({ kind: "vote-revealed" });
    // 결말이 정해졌으니 그 결말의 미디어를 미리 받게 한다 (다른 결말의 미디어는 보내지 않는다)
    const ending = pickEnding(this.scenario, this.mediaFacts());
    const assets = endingMediaAssets(this.scenario, ending.id);
    if (assets.length > 0) this.broadcast("media:prefetch", { assets });
    this.announce(
      timedOut ? "투표 시간이 끝났습니다. 개표합니다" : "모든 표가 모였습니다. 개표합니다",
    );
    this.phaseTimer?.clear();
    this.phaseTimer = this.clock.setTimeout(() => this.advancePhase(), 2500);
  }

  private castVote(player: Player, suspectCharacterId: string | undefined) {
    // 지목할 사람이 없으면(결선 후보가 자기뿐) 기권으로 친다
    if (suspectCharacterId) this.votes.set(player.characterId, suspectCharacterId);
    player.hasVoted = true;
    if (this.assignedPlayers().every((p) => p.hasVoted)) this.resolveVote(false);
  }

  /* ───────── 테스트 방 봇 ───────── */

  /** 테스트 방을 시작할 때 모집 인원까지 남은 자리를 AI 봇으로 채운다 */
  private fillWithBots() {
    const empty = this.capacity - this.state.players.size;
    if (empty <= 0) return;
    // 대기실에서 인물을 고르는 시나리오면 남은 인물을 봇에게 나눠 준다
    const taken = new Set([...this.state.players.values()].map((p) => p.characterId));
    const free = shuffle(this.scenario.characters.map((c) => c.id).filter((id) => !taken.has(id)));
    let added = 0;
    for (let n = 1; added < empty; n++) {
      const key = botKey(n);
      if (this.state.players.has(key)) continue;
      const characterId = this.hasSelectPhase() ? "" : free.shift();
      if (characterId === undefined) break;
      this.state.players.set(
        key,
        new Player({
          userId: key,
          nickname: botNickname(n),
          characterId,
          ready: true,
          isBot: true,
        }),
      );
      added += 1;
    }
    if (added > 0) this.announce(`빈 자리 ${added}곳을 AI 봇이 채웠습니다`);
  }

  private bots(): [string, Player][] {
    return [...this.state.players].filter(([, p]) => p.isBot && p.characterId);
  }

  private scheduleBots(action: () => void) {
    if (!this.state.preview || this.bots().length === 0) return;
    this.botTimer?.clear();
    this.botTimer = this.clock.setTimeout(action, BOT_ACTION_MS);
  }

  private botsVote() {
    const phase = this.currentPhase();
    if (phase?.kind !== "vote" || this.state.accusedCharacterId) return;
    const round = this.state.voteRound;
    const candidates = this.voteCandidates();
    for (const [, bot] of this.bots()) {
      // 개표나 결선으로 넘어갔으면 멈춘다. 결선 투표는 따로 예약된다
      if (this.state.accusedCharacterId || this.state.voteRound !== round) return;
      if (bot.hasVoted) continue;
      this.castVote(bot, botVoteTarget(candidates, bot.characterId, phase.allowSelfVote));
    }
  }

  private botsJudge() {
    if (this.currentPhase()?.kind !== "objectives-review") return;
    for (const [, bot] of this.bots()) {
      for (const key of this.state.jury.keys()) {
        this.castJury(bot.characterId, key, botJudgement());
      }
    }
    this.computeResult();
  }

  /** 봇이 전체 채팅에 말한다 */
  private botSay(characterId: string, text: string) {
    const entry = this.bots().find(([, p]) => p.characterId === characterId);
    if (!entry) return;
    const message: ChatMessage = {
      id: `${Date.now()}-${entry[0]}`,
      channel: "all",
      fromSessionId: entry[0],
      characterId,
      text,
      sentAt: Date.now(),
    };
    this.pushChat(message);
    this.broadcast("chat:message", message);
  }

  /* ───────── 밀담 ───────── */

  private whisperPhaseInfo(phase: Phase) {
    const limits = whisperLimits(phase.kind === "discussion" ? phase.whisper : undefined);
    return {
      whisperMax: limits.maxParticipants,
      whisperSec: limits.maxDurationSec,
      whisperPerPlayer: limits.maxPerPlayer,
    };
  }

  /** 페이즈가 바뀌면 열린 밀담을 모두 끝내고 새 페이즈 설정으로 다시 센다 */
  private resetWhispers(phase: Phase) {
    const ended = this.whispers.reset(
      whisperLimits(phase.kind === "discussion" ? phase.whisper : undefined),
    );
    for (const w of ended) this.dropWhisper(w.id);
    this.syncWhispering();
  }

  /** 초대를 받은 사람에게 알리고, 답이 없으면 만료시킨다. 봇은 잠시 뒤 수락한다 */
  private onInvited(whisper: WhisperRecord, from: string, target: string) {
    const bot = this.playerByCharacter(target)?.isBot;
    this.whisperNotice(whisper, `${josa(this.characterName(target), "을/를")} 밀담에 초대했습니다`);
    const client = this.clientByCharacter(target);
    if (client)
      this.sendTo(client, "whisper:invited", { whisperId: whisper.id, fromCharacterId: from });
    this.addWhisperTimer(
      whisper.id,
      this.clock.setTimeout(() => {
        if (!this.whispers.whispers.get(whisper.id)?.invited.includes(target)) return;
        this.whisperNotice(
          whisper,
          `${josa(this.characterName(target), "이/가")} 초대에 답하지 않았습니다`,
        );
        this.respondWhisper(target, whisper.id, false, true);
      }, WHISPER_INVITE_SEC * 1000),
    );
    if (bot) {
      this.addWhisperTimer(
        whisper.id,
        this.clock.setTimeout(() => {
          if (this.respondWhisper(target, whisper.id, true)) return;
          const current = this.whispers.whispers.get(whisper.id);
          if (current) this.botWhisper(current, target);
        }, BOT_ACTION_MS),
      );
    }
  }

  /** 초대에 답한다. 실패하면 이유를 돌려준다 */
  private respondWhisper(characterId: string, whisperId: string, accept: boolean, silent = false) {
    const result = this.whispers.respond(characterId, whisperId, accept);
    if (!result.ok) return result.error;
    const { whisper, started, ended, left } = result.value;
    if (left) this.afterLeave(characterId, left.whisper, left.ended);
    const name = this.characterName(characterId);
    if (!accept) {
      if (!silent) this.whisperNotice(whisper, `${josa(name, "이/가")} 밀담을 거절했습니다`);
      if (ended) this.whisperNotice(whisper, "밀담이 열리지 않았습니다", [whisper.hostId]);
    } else {
      this.whisperNotice(
        whisper,
        started
          ? `${josa(name, "이/가")} 수락해 밀담이 열렸습니다. 여기서 나눈 대화는 참여자에게만 보입니다`
          : `${josa(name, "이/가")} 밀담에 들어왔습니다`,
      );
      if (started) this.fireMedia({ kind: "whisper-start" }, [...whisper.members]);
      if (started && whisper.endsAt > 0) {
        this.addWhisperTimer(
          whisper.id,
          this.clock.setTimeout(() => {
            const current = this.whispers.whispers.get(whisper.id);
            if (!current) return;
            this.whisperNotice(current, "밀담 시간이 끝났습니다");
            this.whispers.end(whisper.id);
            this.dropWhisper(whisper.id);
            this.syncWhispering();
          }, whisper.endsAt - Date.now()),
        );
      }
    }
    if (ended) this.dropWhisper(whisper.id);
    else this.syncWhisper(whisper);
    this.syncWhispering();
    return null;
  }

  private afterLeave(characterId: string, whisper: WhisperRecord, ended: boolean) {
    this.whisperNotice(
      whisper,
      ended
        ? `${josa(this.characterName(characterId), "이/가")} 나가 밀담이 끝났습니다`
        : `${josa(this.characterName(characterId), "이/가")} 밀담에서 나갔습니다`,
    );
    if (ended) this.dropWhisper(whisper.id);
    else this.syncWhisper(whisper);
    // 나간 사람은 더는 이 밀담을 볼 수 없다
    this.syncWhispering();
  }

  /** 밀담 기록을 상태에 옮기고, 들어가 있거나 초대받은 사람에게만 보이게 한다 */
  private syncWhisper(whisper: WhisperRecord) {
    let entry = this.state.whispers.get(whisper.id);
    if (!entry) {
      entry = new WhisperInfo({ id: whisper.id, hostId: whisper.hostId });
      this.state.whispers.set(whisper.id, entry);
    }
    entry.startedAt = whisper.startedAt;
    entry.endsAt = whisper.endsAt;
    entry.members.clear();
    for (const id of whisper.members) entry.members.push(id);
    entry.invited.clear();
    for (const id of whisper.invited) entry.invited.push(id);

    const involved = new Set([...whisper.members, ...whisper.invited]);
    const viewers = this.whisperViewers.get(whisper.id) ?? new Set<string>();
    for (const id of viewers) {
      if (involved.has(id)) continue;
      this.clientByCharacter(id)?.view?.remove(entry);
      viewers.delete(id);
    }
    for (const id of involved) {
      if (viewers.has(id)) continue;
      this.clientByCharacter(id)?.view?.add(entry);
      viewers.add(id);
    }
    this.whisperViewers.set(whisper.id, viewers);
  }

  /** 끝난 밀담을 상태에서 지우고 타이머를 멈춘다 */
  private dropWhisper(whisperId: string) {
    for (const timer of this.whisperTimers.get(whisperId) ?? []) timer.clear();
    this.whisperTimers.delete(whisperId);
    const entry = this.state.whispers.get(whisperId);
    if (entry) {
      for (const id of this.whisperViewers.get(whisperId) ?? []) {
        this.clientByCharacter(id)?.view?.remove(entry);
      }
      this.state.whispers.delete(whisperId);
    }
    this.whisperViewers.delete(whisperId);
  }

  private addWhisperTimer(whisperId: string, timer: Timer) {
    const timers = this.whisperTimers.get(whisperId) ?? [];
    timers.push(timer);
    this.whisperTimers.set(whisperId, timers);
  }

  /** 열린 밀담에 들어가 있는지만 공개한다 */
  private syncWhispering() {
    for (const p of this.state.players.values()) {
      const w = p.characterId ? this.whispers.memberOf(p.characterId) : undefined;
      p.whispering = !!w && w.startedAt > 0;
    }
  }

  /** 밀담 메시지를 그 밀담에 들어가 있는 사람에게만 보낸다 */
  private sendWhisper(whisper: WhisperRecord, message: ChatMessage) {
    this.pushChat(message);
    for (const id of message.whisperMembers ?? whisper.members) {
      const client = this.clientByCharacter(id);
      if (client) this.sendTo(client, "chat:message", message);
    }
  }

  /** 밀담 안내 (그 밀담 참여자에게만) */
  private whisperNotice(whisper: WhisperRecord, text: string, to: string[] = whisper.members) {
    if (to.length === 0) return;
    this.sendWhisper(whisper, {
      id: `${Date.now()}-whisper-${whisper.id}-${this.chatLog.length}`,
      channel: `whisper:${whisper.id}`,
      fromSessionId: null,
      characterId: null,
      text,
      sentAt: Date.now(),
      whisperMembers: [...to],
    });
  }

  /** 봇이 밀담에 말한다 */
  private botWhisper(whisper: WhisperRecord, characterId: string) {
    const entry = this.bots().find(([, p]) => p.characterId === characterId);
    if (!entry || !whisper.members.includes(characterId)) return;
    this.sendWhisper(whisper, {
      id: `${Date.now()}-${entry[0]}-${whisper.id}`,
      channel: `whisper:${whisper.id}`,
      fromSessionId: entry[0],
      characterId,
      text: BOT_WHISPER_LINE,
      sentAt: Date.now(),
      whisperMembers: [...whisper.members],
    });
  }

  /* ───────── 목표 결산·결말 ───────── */

  private openJury() {
    this.state.jury.clear();
    this.juryVotes.clear();
    for (const characterId of this.assignedCharacterIds()) {
      const character = this.scenario.characters.find((c) => c.id === characterId);
      for (const o of character?.objectives ?? []) {
        if (o.judge.kind === "auto") continue;
        this.state.jury.set(
          `${characterId}:${o.id}`,
          new JuryItem({ characterId, objectiveId: o.id, prompt: o.judge.prompt }),
        );
      }
    }
  }

  /** 판정단 한 표. 자기 목표나 이미 판정한 항목은 무시한다 */
  private castJury(voter: string, key: string, achieved: boolean) {
    const item = this.state.jury.get(key);
    if (!item || !voter || voter === item.characterId) return;
    const votes = this.juryVotes.get(key) ?? new Map<string, boolean>();
    if (votes.has(voter)) return;
    votes.set(voter, achieved);
    this.juryVotes.set(key, votes);
    if (achieved) item.yes += 1;
    else item.no += 1;
    item.voters.push(voter);
  }

  private juryVerdict(characterId: string, objectiveId: string, final: boolean) {
    const item = this.state.jury.get(`${characterId}:${objectiveId}`);
    if (!item) return final ? false : null;
    const jurors = Math.max(1, this.assignedCharacterIds().length - 1);
    if (item.yes * 2 > jurors) return true;
    if (item.no * 2 >= jurors) return false;
    if (!final) return null;
    return item.yes > item.no;
  }

  private computeResult(final = false) {
    const accusedId =
      this.state.accusedCharacterId && this.state.accusedCharacterId !== "none"
        ? this.state.accusedCharacterId
        : null;
    const facts: GameFacts = { ...this.facts(), accusedId };
    const ending = pickEnding(this.scenario, facts);
    this.state.endingId = ending.id;
    const holders = (clueId: string) =>
      [...this.owned].filter(([, set]) => set.has(clueId)).map(([id]) => id);
    const result: GameResult = {
      culpritId: this.scenario.characters.find((c) => c.isCulprit)?.id ?? "",
      accusedId,
      votes: Object.fromEntries(this.votes),
      ending: {
        id: ending.id,
        title: ending.title,
        body: renderEndingBody(this.scenario, ending, accusedId),
      },
      solution: this.scenario.solution,
      scores: this.assignedCharacterIds().map((characterId) => {
        const character = this.scenario.characters.find((c) => c.id === characterId);
        if (!character) throw new Error(`없는 인물: ${characterId}`);
        const score = scoreCharacter(this.scenario, character, facts, (objectiveId) =>
          this.juryVerdict(characterId, objectiveId, final),
        );
        return {
          characterId,
          culpritVote: score.culpritVote,
          total: score.total,
          objectives: score.objectives.map((o) => {
            const item = this.state.jury.get(`${characterId}:${o.id}`);
            return item
              ? { ...o, juryYes: item.yes, juryNo: item.no, juryVoters: [...item.voters] }
              : o;
          }),
        };
      }),
      clues: this.scenario.clues.map((c) => ({
        ...toClueView(c),
        holderIds: holders(c.id),
        isKey: c.isKey,
      })),
      secrets: this.scenario.characters.map((c) => ({
        characterId: c.id,
        text: c.script.sealedTruth.text,
      })),
    };
    this.state.result = JSON.stringify(result);
  }

  /* ───────── 도우미 ───────── */

  /** 조건 판정용 진행 상황 */
  private facts(): GameFacts {
    const publicClueIds = new Set<string>();
    for (const card of this.state.cards.values()) if (card.isPublic) publicClueIds.add(card.id);
    return {
      round: currentRound(this.scenario, this.state.phaseIndex),
      owned: this.owned,
      collected: this.collected,
      publicClueIds,
      votes: this.votes,
    };
  }

  /** 인물이 배정된 캐릭터 id (시나리오 순서 = 좌석 순서) */
  private assignedCharacterIds(): string[] {
    const assigned = new Set([...this.state.players.values()].map((p) => p.characterId));
    return this.scenario.characters.map((c) => c.id).filter((id) => assigned.has(id));
  }

  private assignedPlayers(): Player[] {
    return [...this.state.players.values()].filter((p) => p.characterId);
  }

  private playerByCharacter(characterId: string) {
    if (!characterId) return undefined;
    return [...this.state.players.values()].find((p) => p.characterId === characterId);
  }

  private clientByCharacter(characterId: string) {
    for (const [sessionId, p] of this.state.players) {
      if (p.characterId === characterId) return this.clients.getById(sessionId);
    }
    return undefined;
  }

  private characterName(characterId: string) {
    return this.scenario.characters.find((c) => c.id === characterId)?.name ?? "관전자";
  }

  private pushChat(message: ChatMessage) {
    this.chatLog.push(message);
    if (this.chatLog.length > MAX_CHAT_LOG) this.chatLog.shift();
  }

  /** GM 공지 (모두에게) */
  private announce(text: string) {
    const message: ChatMessage = {
      id: `${Date.now()}-gm-${this.chatLog.length}`,
      channel: "gm",
      fromSessionId: null,
      characterId: null,
      text,
      sentAt: Date.now(),
    };
    this.pushChat(message);
    this.broadcast("chat:message", message);
  }
}

function toClueView(clue: Clue): ClueView {
  return {
    id: clue.id,
    code: clue.code,
    title: clue.title,
    body: clue.body,
    imageKey: clue.imageKey,
    category: clue.category,
    source: clue.source,
  };
}

"use client";

import type { MediaCueMessage } from "@mm/game-protocol";
import { cn } from "@mm/ui";
import { SkipForward, Volume2, VolumeX } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { assetUrl } from "@/lib/preload/asset-url";
import { btn, Eyebrow } from "./primitives";
import type { GameSnapshot, MediaHoldInfo, MediaPlayInfo } from "./types";

/**
 * 시나리오 미디어 재생: BGM·환경음(상태로 동기화), 효과음·영상(서버 큐 메시지), 페이즈를 멈춘 영상.
 * 소리는 Web Audio 게인으로 조절한다 (iOS는 audio.volume을 바꿀 수 없다).
 * 브라우저는 사용자 동작 전에 소리를 막으므로 첫 클릭·키 입력에서 오디오를 깨우고, 그 전엔 "소리 켜기"를 보여 준다.
 */

interface Volumes {
  music: number;
  effects: number;
  muted: boolean;
}
const VOLUME_KEY = "mm:volume";
const DEFAULT_VOLUMES: Volumes = { music: 0.7, effects: 0.9, muted: false };
/** 영상이 나오는 동안 배경음을 이만큼 줄인다 */
const DUCK = 0.2;

function loadVolumes(): Volumes {
  try {
    const raw = localStorage.getItem(VOLUME_KEY);
    if (raw) return { ...DEFAULT_VOLUMES, ...(JSON.parse(raw) as Partial<Volumes>) };
  } catch {}
  return DEFAULT_VOLUMES;
}

interface MediaApi {
  volumes: Volumes;
  setVolumes: (v: Partial<Volumes>) => void;
  /** 브라우저가 소리를 막아 둔 상태 */
  blocked: boolean;
  unlock: () => void;
}
const MediaContext = createContext<MediaApi | null>(null);

interface Track {
  key: string;
  el: HTMLAudioElement;
  gain: GainNode;
}

interface VideoState {
  cueId: string;
  url: string;
  posterUrl?: string;
  volume: number;
  display: "fullscreen" | "panel";
  skippable: boolean;
  startedAt: number;
  /** 페이즈를 멈춘 영상이면 끝났을 때 서버에 알린다 */
  hold: boolean;
}

export function MediaProvider({
  state,
  subscribe,
  onDone,
  children,
}: {
  state: GameSnapshot | null;
  subscribe: (fn: (m: MediaCueMessage) => void) => () => void;
  onDone: (cueId: string) => void;
  children: ReactNode;
}) {
  const [volumes, setVolumesState] = useState<Volumes>(DEFAULT_VOLUMES);
  const [blocked, setBlocked] = useState(false);
  const [video, setVideo] = useState<VideoState | null>(null);
  const audio = useRef<{
    ctx: AudioContext;
    music: GainNode;
    effects: GainNode;
    duck: GainNode;
  } | null>(null);
  const tracks = useRef<{ bgm?: Track; ambience?: Track }>({});
  const volumesRef = useRef(volumes);
  const finished = useRef(new Set<string>());

  useEffect(() => setVolumesState(loadVolumes()), []);

  const ensureAudio = useCallback(() => {
    if (audio.current) return audio.current;
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    const ctx = new Ctx();
    const duck = ctx.createGain();
    const music = ctx.createGain();
    const effects = ctx.createGain();
    music.connect(duck).connect(ctx.destination);
    effects.connect(ctx.destination);
    audio.current = { ctx, music, effects, duck };
    return audio.current;
  }, []);

  // 음량 반영
  useEffect(() => {
    volumesRef.current = volumes;
    try {
      localStorage.setItem(VOLUME_KEY, JSON.stringify(volumes));
    } catch {}
    const a = audio.current;
    if (!a) return;
    const t = a.ctx.currentTime;
    a.music.gain.setTargetAtTime(volumes.muted ? 0 : volumes.music, t, 0.05);
    a.effects.gain.setTargetAtTime(volumes.muted ? 0 : volumes.effects, t, 0.05);
  }, [volumes]);

  const setVolumes = useCallback(
    (v: Partial<Volumes>) => setVolumesState((prev) => ({ ...prev, ...v })),
    [],
  );

  const unlock = useCallback(() => {
    const a = ensureAudio();
    if (!a) return;
    const v = volumesRef.current;
    a.music.gain.value = v.muted ? 0 : v.music;
    a.effects.gain.value = v.muted ? 0 : v.effects;
    void a.ctx.resume().then(() => {
      setBlocked(a.ctx.state !== "running");
      for (const tr of Object.values(tracks.current)) void tr?.el.play().catch(() => {});
    });
  }, [ensureAudio]);

  // 첫 사용자 동작에서 오디오를 깨운다
  useEffect(() => {
    const wake = () => unlock();
    window.addEventListener("pointerdown", wake, { once: true });
    window.addEventListener("keydown", wake, { once: true });
    return () => {
      window.removeEventListener("pointerdown", wake);
      window.removeEventListener("keydown", wake);
    };
  }, [unlock]);

  /** 배경음 채널을 상태에 맞춘다 (교차 페이드, 늦게 들어왔으면 이어서) */
  const syncChannel = useCallback(
    (channel: "bgm" | "ambience", play: MediaPlayInfo | undefined) => {
      const current = tracks.current[channel];
      const key = play?.key ?? "";
      if ((current?.key ?? "") === key) return;
      const a = ensureAudio();
      if (!a) return;
      const now = a.ctx.currentTime;
      const fade = Math.max(0.05, (play?.fadeMs ?? 1500) / 1000);
      if (current) {
        current.gain.gain.cancelScheduledValues(now);
        current.gain.gain.setValueAtTime(current.gain.gain.value, now);
        current.gain.gain.linearRampToValueAtTime(0, now + fade);
        setTimeout(
          () => {
            current.el.pause();
            current.el.removeAttribute("src");
            current.gain.disconnect();
          },
          fade * 1000 + 100,
        );
        tracks.current[channel] = undefined;
      }
      if (!play || !key) return;
      const el = new Audio();
      el.crossOrigin = "anonymous";
      el.loop = play.loop;
      el.preload = "auto";
      el.src = assetUrl(key);
      const gain = a.ctx.createGain();
      gain.gain.value = 0;
      a.ctx.createMediaElementSource(el).connect(gain).connect(a.music);
      el.addEventListener(
        "loadedmetadata",
        () => {
          const elapsed = (Date.now() - play.startedAt) / 1000;
          const d = el.duration;
          if (Number.isFinite(d) && d > 0 && elapsed > 1) {
            el.currentTime = play.loop ? elapsed % d : Math.min(elapsed, d);
          }
        },
        { once: true },
      );
      gain.gain.linearRampToValueAtTime(play.volume, now + fade);
      tracks.current[channel] = { key, el, gain };
      el.play()
        .then(() => setBlocked(a.ctx.state !== "running"))
        .catch(() => setBlocked(true));
      if (a.ctx.state !== "running") setBlocked(true);
    },
    [ensureAudio],
  );

  const bgm = state?.bgm;
  const ambience = state?.ambience;
  // 상태 객체는 동기화마다 새로 만들어지지만 syncChannel은 키가 같으면 아무것도 하지 않는다
  useEffect(() => syncChannel("bgm", bgm), [bgm, syncChannel]);
  useEffect(() => syncChannel("ambience", ambience), [ambience, syncChannel]);

  // 효과음·영상 큐
  useEffect(
    () =>
      subscribe((m) => {
        if (m.kind === "sfx") {
          const a = ensureAudio();
          if (a?.ctx.state !== "running") return;
          const el = new Audio(assetUrl(m.asset.key));
          el.crossOrigin = "anonymous";
          const gain = a.ctx.createGain();
          gain.gain.value = m.asset.volume;
          a.ctx.createMediaElementSource(el).connect(gain).connect(a.effects);
          el.addEventListener("ended", () => gain.disconnect(), { once: true });
          void el.play().catch(() => {});
          return;
        }
        setVideo({
          cueId: m.cueId,
          url: assetUrl(m.asset.key),
          posterUrl: m.asset.posterKey ? assetUrl(m.asset.posterKey) : undefined,
          volume: m.asset.volume,
          display: m.display,
          skippable: m.skippable,
          startedAt: m.startedAt,
          hold: false,
        });
      }),
    [subscribe, ensureAudio],
  );

  // 페이즈를 멈춘 영상 (상태). 이미 끝까지 본 영상은 다시 띄우지 않는다
  const hold = state?.hold;
  useEffect(() => {
    if (!hold?.cueId) {
      setVideo((v) => (v?.hold ? null : v));
      return;
    }
    if (finished.current.has(hold.cueId)) return;
    setVideo((v) => (v?.cueId === hold.cueId ? v : holdVideo(hold)));
  }, [hold]);

  // 영상이 나오는 동안 배경음을 줄인다
  useEffect(() => {
    const a = audio.current;
    if (!a) return;
    a.duck.gain.setTargetAtTime(video ? DUCK : 1, a.ctx.currentTime, 0.3);
  }, [video]);

  const closeVideo = useCallback(() => {
    setVideo((v) => {
      if (v?.hold) {
        finished.current.add(v.cueId);
        onDone(v.cueId);
      }
      return null;
    });
  }, [onDone]);

  // 화면을 떠나면 소리를 끈다
  useEffect(
    () => () => {
      for (const tr of Object.values(tracks.current)) tr?.el.pause();
      void audio.current?.ctx.close();
    },
    [],
  );

  const api = useMemo(
    () => ({ volumes, setVolumes, blocked, unlock }),
    [volumes, setVolumes, blocked, unlock],
  );

  return (
    <MediaContext.Provider value={api}>
      {children}
      {video && (
        <VideoLayer
          video={video}
          volume={volumes.muted ? 0 : video.volume * volumes.effects}
          waiting={hold?.cueId === video.cueId ? hold : undefined}
          players={
            state ? Object.values(state.players).filter((p) => p.connected && !p.isBot).length : 0
          }
          onClose={closeVideo}
        />
      )}
    </MediaContext.Provider>
  );
}

function holdVideo(h: MediaHoldInfo): VideoState {
  return {
    cueId: h.cueId,
    url: assetUrl(h.key),
    posterUrl: h.posterKey ? assetUrl(h.posterKey) : undefined,
    volume: h.volume,
    display: h.display === "panel" ? "panel" : "fullscreen",
    skippable: h.skippable,
    startedAt: h.startedAt,
    hold: true,
  };
}

function VideoLayer({
  video,
  volume,
  waiting,
  players,
  onClose,
}: {
  video: VideoState;
  volume: number;
  waiting?: MediaHoldInfo;
  players: number;
  onClose: () => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const [needsTap, setNeedsTap] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.volume = Math.min(1, Math.max(0, volume));
  }, [volume]);

  // 늦게 들어왔으면 지난 만큼 건너뛴다. 소리와 함께 자동 재생이 막히면 음소거로 틀고 탭을 기다린다
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const seek = () => {
      const elapsed = (Date.now() - video.startedAt) / 1000;
      if (elapsed > 1 && Number.isFinite(el.duration)) {
        if (elapsed >= el.duration) return onClose();
        el.currentTime = elapsed;
      }
    };
    el.addEventListener("loadedmetadata", seek, { once: true });
    el.play().catch(() => {
      el.muted = true;
      setNeedsTap(true);
      void el.play().catch(() => {});
    });
    return () => el.removeEventListener("loadedmetadata", seek);
  }, [video.startedAt, onClose]);

  const unmute = () => {
    const el = ref.current;
    if (!el) return;
    el.muted = false;
    setNeedsTap(false);
    void el.play().catch(() => {});
  };

  const full = video.display === "fullscreen";
  return (
    <div
      className={cn(
        "z-[60] flex flex-col bg-black",
        full
          ? "fixed inset-0 items-center justify-center"
          : "fixed bottom-4 right-4 w-[min(360px,calc(100vw-32px))] overflow-hidden rounded-[6px] border border-border shadow-[var(--shadow-raised)]",
      )}
      role="dialog"
      aria-label="영상"
    >
      {/* biome-ignore lint/a11y/useMediaCaption: 시나리오 영상은 대사 없는 연출 영상이다. 대사가 있는 영상을 쓰게 되면 자막 키를 스키마에 추가한다 */}
      <video
        ref={ref}
        src={video.url}
        poster={video.posterUrl}
        playsInline
        preload="auto"
        onEnded={onClose}
        className={cn(full ? "max-h-full w-full flex-1 object-contain" : "aspect-video w-full")}
      />
      <div
        className={cn(
          "flex items-center gap-2",
          full ? "absolute inset-x-0 bottom-0 justify-between p-4 sm:p-6" : "justify-end p-2",
        )}
      >
        {full && waiting && (
          <Eyebrow tone="var(--paper-200)">
            {waiting.doneCount > 0 ? `${waiting.doneCount}/${players}명 시청 완료 · ` : ""}영상이
            끝나면 진행합니다
          </Eyebrow>
        )}
        <div className="ml-auto flex gap-2">
          {needsTap && (
            <button type="button" onClick={unmute} className={cn(btn.base, btn.secondary, btn.sm)}>
              <Volume2 size={14} aria-hidden /> 소리 켜기
            </button>
          )}
          {video.skippable && (
            <button type="button" onClick={onClose} className={cn(btn.base, btn.outline, btn.sm)}>
              <SkipForward size={14} aria-hidden /> 건너뛰기
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** 상단 바의 소리 조절. MediaProvider 밖에서는 그리지 않는다 */
export function SoundControl() {
  const api = useContext(MediaContext);
  const [open, setOpen] = useState(false);
  if (!api) return null;
  const { volumes, setVolumes, blocked, unlock } = api;
  if (blocked) {
    return (
      <button type="button" onClick={unlock} className={cn(btn.base, btn.outline, btn.sm)}>
        <Volume2 size={14} aria-hidden /> 소리 켜기
      </button>
    );
  }
  const Icon = volumes.muted ? VolumeX : Volume2;
  return (
    <div className="relative">
      <button
        type="button"
        aria-label="소리 설정"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={cn(btn.base, btn.ghost, btn.sm, "px-2")}
      >
        <Icon size={16} aria-hidden />
      </button>
      {open && (
        <div className="absolute right-0 top-full z-40 mt-2 w-60 space-y-3 rounded-[6px] border border-border bg-card p-4 shadow-[var(--shadow-raised)]">
          {(
            [
              ["music", "배경음"],
              ["effects", "효과음·영상"],
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="block text-sm">
              <span className="mb-1 flex justify-between text-muted-foreground">
                {label}
                <span className="font-mono text-xs">{Math.round(volumes[k] * 100)}</span>
              </span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={volumes[k]}
                onChange={(e) => setVolumes({ [k]: Number(e.target.value), muted: false })}
                className="w-full accent-[var(--primary)]"
              />
            </label>
          ))}
          <button
            type="button"
            onClick={() => setVolumes({ muted: !volumes.muted })}
            className={cn(btn.base, btn.outline, btn.sm, "w-full")}
          >
            {volumes.muted ? "소리 켜기" : "모두 음소거"}
          </button>
        </div>
      )}
    </div>
  );
}

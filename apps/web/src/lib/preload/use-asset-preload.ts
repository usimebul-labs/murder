"use client";

import { type AssetKind, collectPublicAssets, type PublicScenario } from "@mm/scenario-schema";
import { useCallback, useEffect, useRef, useState } from "react";
import { cacheNameFor, registerAssetWorker, touchAndPrune } from "./cache-store";
import { AssetPreloader, type PreloadProgress } from "./scheduler";

/**
 * 대기실에 들어와 공개 시나리오를 받으면 이번 게임에 쓸 리소스를 미리 받기 시작한다.
 * 페이즈가 바뀌면 우선순위를 다시 맞추고, 게임 중에는 한 번에 하나씩 천천히 받는다.
 */
export function useAssetPreload(
  scenarioVersionId: string,
  scenario: PublicScenario | null,
  phaseIndex: number,
  status: "lobby" | "playing" | "finished" | undefined,
) {
  const [progress, setProgress] = useState<PreloadProgress | null>(null);
  const preloader = useRef<AssetPreloader | null>(null);

  useEffect(() => registerAssetWorker(), []);

  // 시나리오 버전마다 하나
  useEffect(() => {
    const name = cacheNameFor(scenarioVersionId);
    void touchAndPrune(name);
    const p = new AssetPreloader(name, setProgress);
    preloader.current = p;
    return () => {
      p.stop();
      preloader.current = null;
    };
  }, [scenarioVersionId]);

  useEffect(() => {
    if (scenario) preloader.current?.setManifest(collectPublicAssets(scenario));
  }, [scenario]);

  useEffect(() => {
    if (!status || status === "finished") return;
    preloader.current?.setPhase(status === "lobby" ? -1 : phaseIndex, status === "playing");
  }, [phaseIndex, status]);

  const prefetch = useCallback(
    (assets: { key: string; kind: AssetKind; bytes?: number; posterKey?: string }[]) =>
      preloader.current?.prefetch(
        assets.flatMap((a) => [
          a,
          ...(a.posterKey ? [{ key: a.posterKey, kind: "image" as const }] : []),
        ]),
      ),
    [],
  );

  return { progress, prefetch };
}

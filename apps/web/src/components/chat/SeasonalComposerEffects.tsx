import { useEffect, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import {
  HolidaySnowPalettes,
  mountHolidaySnow,
  type HolidaySnowHandle,
} from "./holidaySnowRuntime.js";
import {
  HolidayFrostPalettes,
  mountHolidayFrost,
  type HolidayFrostHandle,
} from "./holidayFrostRuntime.js";

function readComposerTextLength(scope: HTMLElement | null): number {
  const form = scope?.closest("form");
  const editor = form?.querySelector("textarea, [contenteditable='true']");
  return editor?.textContent?.length ?? 0;
}

export function SeasonalComposerSnow() {
  const enabled = useClientSettings((settings) => settings.seasonalEffectsEnabled);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const { resolvedTheme } = useTheme();
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const effectRef = useRef<HolidaySnowHandle | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the imperative snow canvas simulation mounted in step with this composer surface.
  useEffect(() => {
    if (!enabled) return;
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;

    const effect = mountHolidaySnow({
      host,
      canvas,
      getTextLength: () => readComposerTextLength(host),
      palette: document.documentElement.classList.contains("dark")
        ? HolidaySnowPalettes.dark
        : HolidaySnowPalettes.light,
      reducedMotion,
      geometry: { canvasTop: -95 },
    });
    effectRef.current = effect;

    const form = host.closest("form");
    const onInput = () => effect.onTextLength(readComposerTextLength(host));
    form?.addEventListener("input", onInput);
    effect.onTextLength(readComposerTextLength(host));

    return () => {
      form?.removeEventListener("input", onInput);
      effect.destroy();
      effectRef.current = null;
    };
  }, [enabled, reducedMotion]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the mounted snow simulation palette synchronized with the app theme without losing accumulated snow.
  useEffect(() => {
    effectRef.current?.setPalette(
      resolvedTheme === "dark" ? HolidaySnowPalettes.dark : HolidaySnowPalettes.light,
    );
  }, [resolvedTheme]);

  if (!enabled) return null;

  return (
    <div
      ref={hostRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-30 overflow-visible"
      data-testid="seasonal-composer-snow"
    >
      <canvas ref={canvasRef} className="absolute block" />
    </div>
  );
}

export function SeasonalComposerFrost() {
  const enabled = useClientSettings((settings) => settings.seasonalEffectsEnabled);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const { resolvedTheme } = useTheme();
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const effectRef = useRef<HolidayFrostHandle | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the imperative frost canvas simulation mounted in step with this composer surface.
  useEffect(() => {
    if (!enabled) return;
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;

    const effect = mountHolidayFrost({
      host,
      canvas,
      card: host.parentElement ?? host,
      getTextLength: () => readComposerTextLength(host),
      palette: document.documentElement.classList.contains("dark")
        ? HolidayFrostPalettes.dark
        : HolidayFrostPalettes.light,
      reducedMotion,
    });
    effectRef.current = effect;

    const form = host.closest("form");
    const onInput = () => effect.onTextLength(readComposerTextLength(host));
    form?.addEventListener("input", onInput);
    effect.onTextLength(readComposerTextLength(host));

    return () => {
      form?.removeEventListener("input", onInput);
      effect.destroy();
      effectRef.current = null;
    };
  }, [enabled, reducedMotion]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the mounted frost simulation palette synchronized with the app theme without remounting it.
  useEffect(() => {
    effectRef.current?.setPalette(
      resolvedTheme === "dark" ? HolidayFrostPalettes.dark : HolidayFrostPalettes.light,
    );
  }, [resolvedTheme]);

  if (!enabled) return null;

  return (
    <div
      ref={hostRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0 overflow-hidden rounded-[inherit]"
      data-testid="seasonal-composer-frost"
    >
      <canvas ref={canvasRef} className="absolute inset-0 block" />
    </div>
  );
}

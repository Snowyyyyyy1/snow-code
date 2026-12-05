import { useEffect, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useClientSettings } from "~/hooks/useSettings";
import { useTheme } from "~/hooks/useTheme";
import { HolidaySnowPalettes, mountHolidaySnow } from "./holidaySnowRuntime.js";
import { HolidayFrostPalettes, mountHolidayFrost } from "./holidayFrostRuntime.js";

type ThemePalettes<Palette> = Record<"dark" | "light", Palette>;

interface ComposerEffectHandle<Palette> {
  onTextLength: (length: number) => void;
  setPalette: (palette: Palette) => void;
  destroy: () => void;
}

interface ComposerEffectMountInput<Palette> {
  host: HTMLDivElement;
  canvas: HTMLCanvasElement;
  getTextLength: () => number;
  palette: Palette;
  reducedMotion: boolean;
}

function readComposerTextLength(scope: HTMLElement | null): number {
  const form = scope?.closest("form");
  const editor = form?.querySelector("textarea, [contenteditable='true']");
  return editor?.textContent?.length ?? 0;
}

function useComposerEffect<Palette>(
  palettes: ThemePalettes<Palette>,
  mount: (input: ComposerEffectMountInput<Palette>) => ComposerEffectHandle<Palette>,
) {
  const enabled = useClientSettings((settings) => settings.seasonalEffectsEnabled);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const { resolvedTheme } = useTheme();
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const effectRef = useRef<ComposerEffectHandle<Palette> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the imperative canvas simulation mounted in step with this composer surface.
  useEffect(() => {
    if (!enabled) return;
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;

    const effect = mount({
      host,
      canvas,
      getTextLength: () => readComposerTextLength(host),
      palette: document.documentElement.classList.contains("dark") ? palettes.dark : palettes.light,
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
  }, [enabled, reducedMotion, palettes, mount]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Swap the palette of the mounted simulation on theme change without losing its state.
  useEffect(() => {
    effectRef.current?.setPalette(resolvedTheme === "dark" ? palettes.dark : palettes.light);
  }, [resolvedTheme, palettes]);

  return { enabled, hostRef, canvasRef };
}

function mountComposerSnow(input: ComposerEffectMountInput<(typeof HolidaySnowPalettes)["dark"]>) {
  return mountHolidaySnow({ ...input, geometry: { canvasTop: -95 } });
}

function mountComposerFrost(
  input: ComposerEffectMountInput<(typeof HolidayFrostPalettes)["dark"]>,
) {
  return mountHolidayFrost({ ...input, card: input.host.parentElement ?? input.host });
}

export function SeasonalComposerSnow() {
  const { enabled, hostRef, canvasRef } = useComposerEffect(HolidaySnowPalettes, mountComposerSnow);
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
  const { enabled, hostRef, canvasRef } = useComposerEffect(
    HolidayFrostPalettes,
    mountComposerFrost,
  );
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

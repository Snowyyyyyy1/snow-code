import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { SeasonalComposerFrost, SeasonalComposerSnow } from "./SeasonalComposerEffects";

function seasonalEffectsSettings(enabled: boolean) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, seasonalEffectsEnabled: enabled });
  return {
    [Symbol.dispose]: () => __resetClientSettingsPersistenceForTests(),
  };
}

function SeasonalComposerFixture() {
  return (
    <form>
      <div className="relative h-28 w-[640px]">
        <SeasonalComposerSnow />
        <div className="relative h-full rounded-2xl">
          <SeasonalComposerFrost />
          <div
            className="h-full"
            contentEditable
            data-testid="composer-editor"
            suppressContentEditableWarning
          />
        </div>
      </div>
    </form>
  );
}

function canvasHasPaint(canvas: HTMLCanvasElement | null): boolean {
  const context = canvas?.getContext("2d");
  if (!canvas || !context) return false;
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let index = 3; index < pixels.length; index += 4) {
    if (pixels[index] !== 0) return true;
  }
  return false;
}

describe("SeasonalComposerEffects", () => {
  it("renders painted snow and frost canvases when enabled", async () => {
    using _settings = seasonalEffectsSettings(true);
    await using screen = await render(<SeasonalComposerFixture />);

    await expect.element(screen.getByTestId("seasonal-composer-snow")).toBeInTheDocument();
    await expect.element(screen.getByTestId("seasonal-composer-frost")).toBeInTheDocument();
    await vi.waitFor(() => {
      const snowCanvas = screen
        .getByTestId("seasonal-composer-snow")
        .element()
        .querySelector("canvas");
      expect(canvasHasPaint(snowCanvas)).toBe(true);
    });
    await vi.waitFor(() => {
      const frostCanvas = screen
        .getByTestId("seasonal-composer-frost")
        .element()
        .querySelector("canvas");
      expect(canvasHasPaint(frostCanvas)).toBe(true);
    });

    const editor = screen.getByTestId("composer-editor").element();
    editor.textContent = "hello";
    await act(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));
    editor.textContent = "";
    await act(() => editor.dispatchEvent(new InputEvent("input", { bubbles: true })));
  });

  it("does not render when the appearance setting is off", async () => {
    using _settings = seasonalEffectsSettings(false);
    await using screen = await render(<SeasonalComposerFixture />);

    expect(screen.container.querySelector('[data-testid="seasonal-composer-snow"]')).toBeNull();
    expect(screen.container.querySelector('[data-testid="seasonal-composer-frost"]')).toBeNull();
  });
});

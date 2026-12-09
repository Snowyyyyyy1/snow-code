import { CHARACTER_STATES, type CharacterState } from "@t3tools/bot-character";
import { ProviderInstanceId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type BotActivityThread,
  type BotAvatarState,
  botActivity,
  botActivityBeat,
  botCommandActivity,
  botLiveItemActivity,
  botThreadActivity,
  botToolActivity,
  botWorkItemActivity,
  toolNameParts,
} from "./botActivity.ts";
import type { ThreadRunSummary, ThreadRuntimeSummary } from "./state/models.ts";

// The app's avatar states and the engine's must stay the same set.
const fromApp = (state: BotAvatarState): CharacterState => state;
const toApp = (state: CharacterState): BotAvatarState => state;

it("covers every avatar state the app sends", () => {
  expect(CHARACTER_STATES.map(toApp).map(fromApp)).toEqual([...CHARACTER_STATES]);
  expect(CHARACTER_STATES).toHaveLength(22);
});

const runtime = (status: ThreadRuntimeSummary["status"]): ThreadRuntimeSummary => ({
  status,
  activeRunId: status === "idle" ? null : RunId.make("run-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  updatedAt: "2026-12-01T00:00:00.000Z",
});

const latestRun = (status: ThreadRunSummary["status"]): ThreadRunSummary => ({
  runId: RunId.make("run-1"),
  status,
  requestedAt: null,
  startedAt: null,
  completedAt: null,
  assistantMessageId: null,
});

const thread = (
  overrides: Partial<BotActivityThread & { updatedAt: string; archivedAt: string | null }> = {},
) => ({
  runtime: runtime("idle"),
  latestRun: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  updatedAt: "2026-12-01T00:00:00.000Z",
  archivedAt: null,
  ...overrides,
});

describe("botLiveItemActivity", () => {
  it("names the bot tool that is running, whatever prefix the provider adds", () => {
    for (const toolName of ["recall", "mcp__t3-code__recall", "t3-code.recall", "t3-code/recall"]) {
      expect(botLiveItemActivity([{ type: "dynamic_tool", status: "running", toolName }])).toBe(
        "recalling",
      );
    }
    expect(
      botLiveItemActivity([
        { type: "dynamic_tool", status: "running", toolName: "mcp__t3-code__memory_write" },
      ]),
    ).toBe("remembering");
    expect(
      botLiveItemActivity([{ type: "dynamic_tool", status: "running", toolName: "bot_handoff" }]),
    ).toBe("handingOff");
  });

  it("reads the newest running item and skips finished ones", () => {
    expect(
      botLiveItemActivity([
        { type: "web_search", status: "running" },
        { type: "dynamic_tool", status: "completed", toolName: "bot_consult" },
      ]),
    ).toBe("browsing");
    expect(
      botLiveItemActivity([{ type: "dynamic_tool", status: "running", toolName: "deploy" }]),
    ).toBe("working");
    expect(botLiveItemActivity([{ type: "command_execution", status: "completed" }])).toBeNull();
  });
});

describe("toolNameParts", () => {
  it("splits every provider's way of naming an MCP tool", () => {
    expect(toolNameParts("mcp__t3-code__recall")).toEqual({ server: "t3-code", tool: "recall" });
    expect(toolNameParts("mcp__claude-in-chrome__navigate")).toEqual({
      server: "claude-in-chrome",
      tool: "navigate",
    });
    expect(toolNameParts("t3-code.recall")).toEqual({ server: "t3-code", tool: "recall" });
    expect(toolNameParts("t3-code/recall")).toEqual({ server: "t3-code", tool: "recall" });
    expect(toolNameParts("t3-code:recall")).toEqual({ server: "t3-code", tool: "recall" });
    expect(toolNameParts("Read")).toEqual({ server: null, tool: "read" });
  });
});

describe("botToolActivity", () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["Read", "reading"],
    ["read_file", "reading"],
    ["mcp__filesystem__read_text_file", "reading"],
    ["LS", "reading"],
    ["Grep", "searching"],
    ["Glob", "searching"],
    ["codebase_search", "searching"],
    ["Edit", "editing"],
    ["Write", "editing"],
    ["MultiEdit", "editing"],
    ["apply_patch", "editing"],
    ["str_replace_based_edit_tool", "editing"],
    ["WebFetch", "browsing"],
    ["fetch.fetch", "browsing"],
    ["mcp__claude-in-chrome__navigate", "browsing"],
    ["playwright/browser_click", "browsing"],
    ["mcp__t3-code__preview_open", "browsing"],
    ["view_image", "viewing"],
    ["mcp__t3-code__device_screenshot", "viewing"],
    ["mcp__playwright__browser_take_screenshot", "viewing"],
    ["mcp__t3-code__device_open", "operating"],
    ["mcp__computer-use__left_click", "operating"],
    ["cua.computer_click", "operating"],
    ["mcp__vmpal__vmpal_key", "operating"],
    ["Agent", "delegating"],
    ["Task", "delegating"],
    ["mcp__t3-code__t3_thread_launch", "delegating"],
    ["t3-code.delegate_task", "delegating"],
    ["spawn_agent", "delegating"],
    ["mcp__github__create_pull_request", "committing"],
    ["git_commit", "committing"],
    ["git_status", "reading"],
    ["mcp__t3-code__recall", "recalling"],
    ["t3-code/memory_write", "remembering"],
    ["bot_consult", "consulting"],
    ["mcp__t3-code__bot_handoff", "handingOff"],
  ];
  it.each(cases)("%s → %s", (toolName, activity) => {
    expect(botToolActivity(toolName)).toBe(activity);
  });

  it("looks at what a read opens and what a shell tool runs", () => {
    expect(botToolActivity("Read", { file_path: "/tmp/shot.PNG" })).toBe("viewing");
    expect(botToolActivity("Read", { file_path: "/tmp/notes.md" })).toBe("reading");
    expect(botToolActivity("bash", { command: "pnpm test" })).toBe("testing");
    expect(botToolActivity("run_terminal_cmd", { command: "git push" })).toBe("committing");
    expect(botToolActivity("shell", {})).toBeNull();
  });

  it("knows nothing about tools it has never seen", () => {
    expect(botToolActivity("deploy")).toBeNull();
    expect(botToolActivity("mcp__linear__list_issues")).toBeNull();
    expect(botToolActivity("TodoWrite")).toBeNull();
  });
});

describe("botCommandActivity", () => {
  const cases: ReadonlyArray<readonly [string, string | null]> = [
    // tests, type checks and lint
    ["pnpm test", "testing"],
    ["pnpm --filter @t3tools/web test -- BotAvatar", "testing"],
    ["pnpm -C apps/web vitest run src/x.test.ts", "testing"],
    ["npx vitest run", "testing"],
    ["npm run test:unit", "testing"],
    ["yarn jest --watch=false", "testing"],
    ["bun test", "testing"],
    ["vp test packages/client-runtime", "testing"],
    ["vp check", "testing"],
    ["node scripts/snow-fast-check.ts", "testing"],
    ["pytest -q tests/", "testing"],
    ["python -m pytest -p no:cacheprovider", "testing"],
    ["uv run pytest", "testing"],
    ["cargo test --workspace", "testing"],
    ["go test ./...", "testing"],
    ["swift test", "testing"],
    ["xcodebuild -scheme App test", "testing"],
    ["tsc --noEmit -p tsconfig.json", "testing"],
    ["oxlint src", "testing"],
    ["make check", "testing"],
    // builds and installs
    ["pnpm install --frozen-lockfile", "building"],
    ["pnpm i", "building"],
    ["npm ci", "building"],
    ["pnpm build", "building"],
    ["npm run build:web", "building"],
    ["vp build", "building"],
    ["cargo build --release", "building"],
    ["go build ./cmd/app", "building"],
    ["swift build", "building"],
    ["xcodebuild -scheme App -configuration Release", "building"],
    ["make", "building"],
    ["tuist generate", "building"],
    ["brew install ripgrep", "building"],
    ["pip install -r requirements.txt", "building"],
    ["python3 -m pip install requests", "building"],
    ["uv sync", "building"],
    ["docker build -t app .", "building"],
    ["node gallery/build.mjs esbuild out.html", "building"],
    // git
    ["git commit -m 'feat: states'", "committing"],
    ["git push origin HEAD", "committing"],
    ["git -C ~/Code/app commit -am wip", "committing"],
    ["git add -A && git commit -m x", "committing"],
    ["gh pr create --fill", "committing"],
    ["git status --short", "reading"],
    ["git diff HEAD~1", "reading"],
    ["gh pr view 12", "reading"],
    ["gh api repos/o/r/pulls", "reading"],
    ["git grep -n botActivity", "searching"],
    // web
    ["curl -s https://example.com | jq .", "browsing"],
    ["wget https://example.com/file.tar.gz", "browsing"],
    // search
    ["rg -n botActivity packages", "searching"],
    ["grep -rn TODO src | head -20", "searching"],
    ["find . -name '*.ts'", "searching"],
    ["fd snow.ts", "searching"],
    // reading
    ["cat package.json", "reading"],
    ["sed -n 1,80p src/botActivity.ts", "reading"],
    ["head -50 README.md", "reading"],
    ["ls -la", "reading"],
    // editing
    ["sed -i '' 's/a/b/' file.ts", "editing"],
    ["cat > notes.md <<'EOF'\npnpm test\ngit push\nEOF", "editing"],
    ["echo hi >> log.txt", "editing"],
    ["mkdir -p out && cp a b", "editing"],
    ["apply_patch <<'PATCH'\n*** Begin Patch\n*** End Patch\nPATCH", "editing"],
    ["prettier --write src", "editing"],
    ["vp fmt", "editing"],
    // devices and images
    ["xcrun simctl io booted screenshot shot.png", "viewing"],
    ["xcrun simctl launch booted com.app", "operating"],
    ["adb shell input tap 10 10", "operating"],
    ["screencapture -x /tmp/s.png", "viewing"],
    // wrappers
    ["/bin/zsh -lc 'cd apps/web && pnpm vitest run'", "testing"],
    ['bash -c "git push"', "committing"],
    ["CI=1 FORCE_COLOR=0 pnpm test", "testing"],
    ["timeout 60 cargo test", "testing"],
    ["rtk proxy pnpm install", "building"],
    ["sudo apt-get install -y jq", "building"],
    ["cd apps/web && pnpm install && pnpm test", "testing"],
    ["pnpm test 2>&1 | tail -20", "testing"],
    ["pnpm test > /tmp/test.log", "testing"],
    ["cat a.ts 2>/dev/null", "reading"],
    // nothing to say
    ["cd apps/web", null],
    ["pnpm dev", null],
    ["node -e 'console.log(\"test\")'", null],
    ["python3 -c 'import build'", null],
    ["echo done", null],
    ["sleep 5", null],
    ["", null],
  ];
  it.each(cases)("%j → %s", (command, activity) => {
    expect(botCommandActivity(command)).toBe(activity);
  });
});

describe("botWorkItemActivity", () => {
  it("reads each kind of work item", () => {
    expect(botWorkItemActivity({ type: "web_search", status: "running" })).toBe("browsing");
    expect(botWorkItemActivity({ type: "file_search", status: "running" })).toBe("searching");
    expect(botWorkItemActivity({ type: "file_change", status: "running" })).toBe("editing");
    expect(botWorkItemActivity({ type: "subagent", status: "running" })).toBe("delegating");
    expect(
      botWorkItemActivity({ type: "command_execution", status: "running", input: "pnpm test" }),
    ).toBe("testing");
    expect(
      botWorkItemActivity({ type: "command_execution", status: "running", input: "sleep 5" }),
    ).toBe("working");
  });

  it("trusts the surface and the viewed image the server already worked out", () => {
    expect(
      botWorkItemActivity({
        type: "dynamic_tool",
        status: "running",
        toolName: "navigate",
        toolSurface: "browser",
      }),
    ).toBe("browsing");
    expect(
      botWorkItemActivity({
        type: "dynamic_tool",
        status: "running",
        toolName: "click",
        toolSurface: "computer",
      }),
    ).toBe("operating");
    expect(
      botWorkItemActivity({
        type: "dynamic_tool",
        status: "running",
        toolName: "view_image",
        viewedImagePath: "/tmp/a.png",
      }),
    ).toBe("viewing");
    expect(botWorkItemActivity({ type: "dynamic_tool", status: "running", toolName: null })).toBe(
      "working",
    );
  });
});

describe("botThreadActivity", () => {
  it("puts a question to the user ahead of the work", () => {
    expect(
      botThreadActivity(thread({ runtime: runtime("running"), hasPendingApprovals: true })),
    ).toBe("needsApproval");
    expect(
      botThreadActivity(thread({ runtime: runtime("running"), hasPendingUserInput: true })),
    ).toBe("needsAnswer");
  });

  it("thinks while a run is open, unless the live item says more", () => {
    expect(botThreadActivity(thread({ runtime: runtime("starting") }))).toBe("thinking");
    expect(botThreadActivity(thread({ runtime: runtime("running") }), "recalling")).toBe(
      "recalling",
    );
  });

  it("ignores a stale live item once the run has ended", () => {
    expect(botThreadActivity(thread(), "recalling")).toBe("idle");
    expect(botThreadActivity(thread({ latestRun: latestRun("failed") }))).toBe("failed");
  });
});

describe("botActivity", () => {
  it("shows a waiting question from any thread before work in another", () => {
    expect(
      botActivity([
        thread({ runtime: runtime("running"), updatedAt: "2026-12-02T00:00:00.000Z" }),
        thread({ hasPendingApprovals: true }),
      ]),
    ).toBe("needsApproval");
  });

  it("shows a failure only while it is the newest thread", () => {
    const failed = thread({ latestRun: latestRun("failed") });
    expect(botActivity([failed])).toBe("failed");
    expect(
      botActivity([
        failed,
        thread({ latestRun: latestRun("completed"), updatedAt: "2026-12-02T00:00:00.000Z" }),
      ]),
    ).toBe("idle");
  });

  it("leaves archived threads out", () => {
    expect(
      botActivity([
        thread({ runtime: runtime("running"), archivedAt: "2026-12-02T00:00:00.000Z" }),
      ]),
    ).toBe("idle");
  });
});

describe("botActivityBeat", () => {
  it("arrives when work starts and finishes when it ends without a failure", () => {
    expect(botActivityBeat("idle", "thinking")).toBe("arrived");
    expect(botActivityBeat("failed", "recalling")).toBe("arrived");
    expect(botActivityBeat("working", "idle")).toBe("finished");
    expect(botActivityBeat("working", "failed")).toBeNull();
    expect(botActivityBeat("thinking", "recalling")).toBeNull();
    expect(botActivityBeat("idle", "testing")).toBe("arrived");
    expect(botActivityBeat("editing", "idle")).toBe("finished");
    expect(botActivityBeat("reading", "editing")).toBeNull();
    expect(botActivityBeat("idle", "idle")).toBeNull();
  });
});

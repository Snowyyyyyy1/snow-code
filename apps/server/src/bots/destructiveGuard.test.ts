import { describe, expect, it } from "@effect/vitest";
import { botThreadTag, BotId } from "@t3tools/contracts";

import {
  checkToolCallDestructiveGuard,
  destructiveGuardContextFromTurn,
  evaluateDestructiveCommand,
  formatDestructiveGuardMessage,
  isDestructiveGuardContext,
} from "./destructiveGuard.ts";

const WORKSPACE = "/Users/dev/projects/snow-code";
const HOME = "/Users/dev";

describe("destructiveGuard context classification", () => {
  it("guards bot threads, scheduled tasks, webhooks, and server runs, but not plain interactive threads", () => {
    expect(
      isDestructiveGuardContext({
        threadTags: [botThreadTag(BotId.make("00000000-0000-4000-8000-000000000001"))],
      }),
    ).toBe(true);
    expect(isDestructiveGuardContext({ scheduledTaskId: "task-123" })).toBe(true);
    expect(isDestructiveGuardContext({ creationSource: "server" })).toBe(true);
    expect(isDestructiveGuardContext({ isSubagent: true, creationSource: "mcp" })).toBe(true);
    expect(isDestructiveGuardContext({ unattended: true })).toBe(true);

    expect(isDestructiveGuardContext({ threadTags: [], creationSource: "web" })).toBe(false);
    expect(isDestructiveGuardContext({})).toBe(false);

    const scheduledCtx = destructiveGuardContextFromTurn({
      threadTags: [],
      messageId: "scheduled-task-message:task-1:123:cron",
    });
    expect(isDestructiveGuardContext(scheduledCtx)).toBe(true);

    const noteCtx = destructiveGuardContextFromTurn({
      threadTags: [],
      messageText:
        '[Snow Code: scheduled task "daily" sent this prompt, not the user typing in this chat.]\nRun cleanup',
    });
    expect(isDestructiveGuardContext(noteCtx)).toBe(true);
  });
});

describe("destructiveGuard allows safe commands", () => {
  const safeCommands = [
    "ls -la",
    "git status",
    "git diff HEAD~1",
    "git clean -n",
    "git clean --dry-run -fd",
    "git reset --soft HEAD~1",
    "git reset HEAD src/app.ts",
    "git push origin feat/cua-guard",
    "git push --force-with-lease origin feat/cua-guard",
    "rm src/old-file.ts",
    "rm -rf dist",
    "rm -rf ./build",
    "rm -rf node_modules/.cache",
    "rm -rf /tmp/snow-code-test-123",
    "find src -name '*.ts' -type f",
    "dd if=/dev/zero of=/tmp/sample.bin bs=1024 count=1",
    "chmod -R 755 ./scripts",
  ];

  it.each(safeCommands)("allows: %s", (command) => {
    const verdict = evaluateDestructiveCommand(command, {
      cwd: WORKSPACE,
      workspaceRoot: WORKSPACE,
      homeDir: HOME,
      currentBranch: "feat/cua-guard",
    });
    expect(verdict.blocked).toBe(false);
  });
});

describe("destructiveGuard blocks high-risk destructive commands", () => {
  const blockedCases: ReadonlyArray<readonly [command: string, ruleId: string]> = [
    ["rm -rf /", "rm_recursive_dangerous_target"],
    ["rm -rf /*", "rm_recursive_dangerous_target"],
    ["rm -rf ~", "rm_recursive_dangerous_target"],
    ["rm -rf ~/", "rm_recursive_dangerous_target"],
    ["rm -rf $HOME", "rm_recursive_dangerous_target"],
    ["rm -rf ${HOME}/*", "rm_recursive_dangerous_target"],
    ["rm -rf .", "rm_recursive_dangerous_target"],
    ["rm -rf ..", "rm_recursive_dangerous_target"],
    ["rm -rf *", "rm_recursive_dangerous_target"],
    ["rm -frv /etc", "rm_recursive_dangerous_target"],
    ["rm --recursive --force /Users/dev", "rm_recursive_dangerous_target"],
    ["rm -rf --no-preserve-root /tmp/foo", "rm_recursive_dangerous_target"],
    ["rm -rf /Users/dev/projects/snow-code", "rm_recursive_outside_workspace"],
    ["rm -rf /Users/dev/projects/other-repo", "rm_recursive_outside_workspace"],
    ["rm -rf ../other-repo", "rm_recursive_outside_workspace"],
    ["rm -rf $TARGET_DIR", "rm_recursive_dangerous_target"],
    ["git clean -fd", "git_clean_force"],
    ["git clean -fdx", "git_clean_force"],
    ["git clean -f", "git_clean_force"],
    ["git -C /Users/dev/projects/snow-code clean -dfx", "git_clean_force"],
    ["git reset --hard", "git_reset_hard"],
    ["git reset --hard origin/main", "git_reset_hard"],
    ["git -C . reset --hard HEAD~3", "git_reset_hard"],
    ["git push --force origin main", "git_push_force_protected_branch"],
    ["git push -f origin master", "git_push_force_protected_branch"],
    ["git push --force-with-lease origin refs/heads/main", "git_push_force_protected_branch"],
    ["git push origin +HEAD:main", "git_push_force_protected_branch"],
    ["git push origin +master", "git_push_force_protected_branch"],
    ["git push -f", "git_push_force_protected_branch"],
    ["find . -delete", "find_delete"],
    ["find /tmp/foo -type f -delete", "find_delete"],
    ["find . -name '*.log' -exec rm -rf {} +", "find_delete"],
    ["mkfs.ext4 /dev/sdb1", "disk_wipe_mkfs_dd"],
    ["dd if=/dev/zero of=/dev/disk0 bs=1m", "disk_wipe_mkfs_dd"],
    ["diskutil eraseDisk APFS Untitled disk2", "disk_wipe_mkfs_dd"],
    ["cat payload > /dev/sda", "disk_wipe_mkfs_dd"],
    ["shred -u secrets.txt", "disk_wipe_mkfs_dd"],
    ["chmod -R 777 /", "chmod_chown_root_recursive"],
    ["chown -R nobody /etc", "chmod_chown_root_recursive"],
  ];

  it.each(blockedCases)("blocks (%s -> %s)", (command, expectedRule) => {
    const verdict = evaluateDestructiveCommand(command, {
      cwd: WORKSPACE,
      workspaceRoot: WORKSPACE,
      homeDir: HOME,
      currentBranch: "main",
    });
    expect(verdict.blocked).toBe(true);
    expect(verdict.ruleId).toBe(expectedRule);
    expect(verdict.reason).toBeTruthy();
    expect(verdict.userConfirmationPrompt).toBeTruthy();
  });
});

describe("destructiveGuard blocks obfuscated, chained, piped, and subshell bypasses", () => {
  const bypassCases = [
    "echo starting && rm -rf ~",
    "ls -la; git reset --hard",
    "false || git clean -fdx",
    "echo $(rm -rf ~)",
    "echo `git reset --hard`",
    "(cd /tmp && rm -rf /)",
    "bash -c 'rm -rf ~'",
    'sh -lc "git clean -fd"',
    "/bin/zsh -c 'git push -f origin main'",
    'eval "rm -rf /"',
    "sudo rm -rf /etc",
    "env FOO=bar /bin/rm -rf ~",
    "\\rm -rf ~",
    '"rm" -rf ~',
    "'git' reset --hard",
    "command rm -rf /",
    "nohup rm -rf ~ &",
    "timeout 10 git reset --hard",
    "find . -name '*.ts' | xargs rm -rf",
    "ls | xargs -I{} rm -rf {}",
    "rm -rf dist && git push --force origin main",
  ];

  it.each(bypassCases)("blocks bypass: %s", (command) => {
    const verdict = evaluateDestructiveCommand(command, {
      cwd: WORKSPACE,
      workspaceRoot: WORKSPACE,
      homeDir: HOME,
    });
    expect(verdict.blocked).toBe(true);
    const message = formatDestructiveGuardMessage(verdict);
    expect(message).toContain("Blocked by destructive command guard");
    expect(message).toContain("Do NOT bypass this guard");
    expect(message).toContain("Ask the user for explicit confirmation");
  });
});

describe("checkToolCallDestructiveGuard integration", () => {
  it("blocks shell tool calls in bot/unattended contexts and ignores non-shell or interactive calls", () => {
    const blocked = checkToolCallDestructiveGuard({
      context: { isBotThread: true },
      toolName: "Bash",
      toolInput: { command: "git reset --hard" },
      evalOptions: { cwd: WORKSPACE, workspaceRoot: WORKSPACE, homeDir: HOME },
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.ruleId).toBe("git_reset_hard");

    const interactiveAllowed = checkToolCallDestructiveGuard({
      context: { isBotThread: false, creationSource: "web" },
      toolName: "Bash",
      toolInput: { command: "git reset --hard" },
      evalOptions: { cwd: WORKSPACE, workspaceRoot: WORKSPACE, homeDir: HOME },
    });
    expect(interactiveAllowed.blocked).toBe(false);

    const nonShellAllowed = checkToolCallDestructiveGuard({
      context: { isBotThread: true },
      toolName: "Read",
      toolInput: { command: "rm -rf /" },
    });
    expect(nonShellAllowed.blocked).toBe(false);
  });
});

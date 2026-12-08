import * as NodeOS from "node:os";
import { botIdFromThreadTags, type OrchestrationV2CreationSource } from "@t3tools/contracts";

function posixBasename(input: string): string {
  const trimmed = input.replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index === -1 ? trimmed : trimmed.slice(index + 1);
}

function posixNormalize(input: string): string {
  const absolute = input.startsWith("/");
  const parts = input.split("/");
  const stack: Array<string> = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!absolute) {
        stack.push("..");
      }
      continue;
    }
    stack.push(part);
  }
  const joined = stack.join("/");
  return absolute ? `/${joined}` : joined || ".";
}

function posixJoin(base: string, tail: string): string {
  return posixNormalize(`${base}/${tail}`);
}

function posixResolve(base: string, target: string): string {
  return target.startsWith("/") ? posixNormalize(target) : posixNormalize(`${base}/${target}`);
}

export type DestructiveGuardRuleId =
  | "rm_recursive_dangerous_target"
  | "rm_recursive_outside_workspace"
  | "xargs_destructive_rm"
  | "git_clean_force"
  | "git_reset_hard"
  | "git_push_force_protected_branch"
  | "find_delete"
  | "disk_wipe_mkfs_dd"
  | "chmod_chown_root_recursive";

export interface DestructiveGuardDecision {
  readonly blocked: boolean;
  readonly ruleId?: DestructiveGuardRuleId;
  readonly matchedSegment?: string;
  readonly reason?: string;
  readonly userConfirmationPrompt?: string;
}

export interface DestructiveGuardContext {
  readonly threadTags?: ReadonlyArray<string> | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly isBotThread?: boolean | undefined;
  readonly isSubagent?: boolean | undefined;
  readonly creationSource?: OrchestrationV2CreationSource | string | undefined;
  readonly unattended?: boolean | undefined;
}

export interface DestructiveGuardEvalOptions {
  readonly cwd?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly homeDir?: string | undefined;
  readonly currentBranch?: string | undefined;
}

const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "shell",
  "terminal",
  "execute_command",
  "run_command",
  "run_shell_command",
  "exec",
  "sh",
  "zsh",
  "cmd",
  "powershell",
  "pwsh",
]);

const WRAPPER_COMMANDS_NO_ARG: ReadonlySet<string> = new Set([
  "sudo",
  "doas",
  "command",
  "builtin",
  "exec",
  "nohup",
  "time",
  "caffeinate",
]);

const WRAPPER_COMMANDS_WITH_OPTIONAL_FLAGS: ReadonlySet<string> = new Set([
  "env",
  "nice",
  "ionice",
  "stdbuf",
]);

const SHELL_INTERPRETERS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "ash",
  "fish",
]);

const PROTECTED_SYSTEM_PATHS: ReadonlySet<string> = new Set([
  "/",
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/home",
  "/lib",
  "/lib64",
  "/opt",
  "/proc",
  "/root",
  "/sbin",
  "/sys",
  "/usr",
  "/var",
  "/tmp",
  "/private/tmp",
  "/applications",
  "/library",
  "/system",
  "/users",
  "/volumes",
]);

const GIT_GLOBAL_FLAGS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

const DISKUTIL_DESTRUCTIVE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "erasedisk",
  "erasevolume",
  "zerodisk",
  "randomdisk",
  "partitiondisk",
  "reformat",
  "secureerase",
]);

const PROTECTED_BRANCH_NAMES: ReadonlySet<string> = new Set(["main", "master"]);

const ALLOW_DECISION: DestructiveGuardDecision = { blocked: false };

export function isDestructiveGuardContext(context: DestructiveGuardContext): boolean {
  if (context.unattended === true) return true;
  if (context.scheduledTaskId !== undefined && context.scheduledTaskId.trim() !== "") return true;
  if (context.isBotThread === true) return true;
  if (botIdFromThreadTags(context.threadTags) !== undefined) return true;
  if (context.creationSource === "server") return true;
  if (context.isSubagent === true && context.creationSource === "mcp") return true;
  return false;
}

function isShellToolInvocation(input: {
  readonly toolName?: string | undefined;
  readonly requestKind?: string | undefined;
}): boolean {
  if (input.requestKind === "command") return true;
  if (!input.toolName) return false;
  return SHELL_TOOL_NAMES.has(input.toolName.trim().toLowerCase());
}

function extractShellCommandText(toolInput: unknown): string | undefined {
  if (typeof toolInput === "string") {
    return toolInput.trim() === "" ? undefined : toolInput;
  }
  if (toolInput === null || typeof toolInput !== "object" || Array.isArray(toolInput)) {
    return undefined;
  }
  const record = toolInput as Record<string, unknown>;
  for (const key of ["command", "cmd", "script", "rawCommand", "CommandLine"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") return value;
    if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
      const joined = value.join(" ").trim();
      if (joined !== "") return joined;
    }
  }
  return undefined;
}

function block(
  ruleId: DestructiveGuardRuleId,
  matchedSegment: string,
  reason: string,
): DestructiveGuardDecision {
  const clipped = matchedSegment.trim().slice(0, 200);
  return {
    blocked: true,
    ruleId,
    matchedSegment: clipped,
    reason,
    userConfirmationPrompt: `Ask the user to explicitly confirm before running: \`${clipped}\`.`,
  };
}

export function formatDestructiveGuardMessage(decision: DestructiveGuardDecision): string {
  if (!decision.blocked) return "";
  return [
    `Blocked by destructive command guard (${decision.ruleId ?? "destructive_command"}): ${decision.reason ?? "High-risk destructive shell command is forbidden in unattended or bot execution."}`,
    decision.matchedSegment ? `Matched command: ${decision.matchedSegment}` : "",
    "The command did NOT run. Do NOT bypass this guard via subshells, pipes, scripts, or alternate tools. Ask the user for explicit confirmation first.",
  ]
    .filter(Boolean)
    .join(" ");
}

function splitTopLevelSegments(command: string): Array<string> {
  const segments: Array<string> = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let parenDepth = 0;
  let inBacktick = false;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed !== "") segments.push(trimmed);
    current = "";
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble && !inBacktick) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle && !inBacktick) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === "`" && !inSingle) {
      inBacktick = !inBacktick;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === "(") {
        parenDepth += 1;
        current += ch;
        continue;
      }
      if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
        current += ch;
        continue;
      }
      if (parenDepth === 0) {
        if (ch === ";" || ch === "\n") {
          pushCurrent();
          continue;
        }
        if (
          (ch === "&" && next === "&") ||
          (ch === "|" && next === "|") ||
          (ch === "|" && next === "&")
        ) {
          pushCurrent();
          i += 1;
          continue;
        }
        if (ch === "|" || ch === "&") {
          // Do not split `2>&1` or `>&2` file-descriptor redirections.
          const prev = command[i - 1];
          if (ch === "&" && (prev === ">" || prev === "<")) {
            current += ch;
            continue;
          }
          pushCurrent();
          continue;
        }
      }
    }
    current += ch;
  }
  pushCurrent();
  return segments;
}

function extractNestedShellSubstitutions(command: string): Array<string> {
  const nested: Array<string> = [];
  let inSingle = false;
  let escaped = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    const next = command[i + 1];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;

    if (ch === "$" && next === "(") {
      let depth = 1;
      let j = i + 2;
      let subSingle = false;
      let subDouble = false;
      let subEscaped = false;
      while (j < command.length && depth > 0) {
        const c = command[j]!;
        if (subEscaped) {
          subEscaped = false;
        } else if (c === "\\" && !subSingle) {
          subEscaped = true;
        } else if (c === "'" && !subDouble) {
          subSingle = !subSingle;
        } else if (c === '"' && !subSingle) {
          subDouble = !subDouble;
        } else if (!subSingle && !subDouble) {
          if (c === "(") depth += 1;
          else if (c === ")") depth -= 1;
        }
        j += 1;
      }
      const inner = command.slice(i + 2, j - (depth === 0 ? 1 : 0)).trim();
      if (inner !== "") nested.push(inner);
      i = j - 1;
      continue;
    }

    if (ch === "`") {
      let j = i + 1;
      let subEscaped = false;
      while (j < command.length) {
        const c = command[j]!;
        if (subEscaped) {
          subEscaped = false;
        } else if (c === "\\") {
          subEscaped = true;
        } else if (c === "`") {
          break;
        }
        j += 1;
      }
      const inner = command.slice(i + 1, j).trim();
      if (inner !== "") nested.push(inner);
      i = j;
    }
  }
  return nested;
}

function tokenizeSegment(segment: string): Array<string> {
  const tokens: Array<string> = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let started = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      started = true;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      started = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      started = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      started = true;
      continue;
    }
    if (!inSingle && !inDouble && /\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

function normalizeBinaryName(token: string): string {
  const stripped = token.replace(/^\\+/, "").trim();
  const base = posixBasename(stripped.replaceAll("\\", "/"));
  return base.toLowerCase();
}

function stripLeadingWrappers(tokens: ReadonlyArray<string>): ReadonlyArray<string> {
  let index = 0;
  while (index < tokens.length) {
    const raw = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      index += 1;
      continue;
    }
    const name = normalizeBinaryName(raw);
    if (WRAPPER_COMMANDS_NO_ARG.has(name)) {
      index += 1;
      while (index < tokens.length && tokens[index]!.startsWith("-")) {
        const flag = tokens[index]!;
        index += 1;
        if (name === "sudo" && (flag === "-u" || flag === "-g" || flag === "-h" || flag === "-C")) {
          index += 1;
        }
      }
      continue;
    }
    if (WRAPPER_COMMANDS_WITH_OPTIONAL_FLAGS.has(name)) {
      index += 1;
      while (index < tokens.length) {
        const arg = tokens[index]!;
        if (arg === "--") {
          index += 1;
          break;
        }
        if (arg.startsWith("-") || (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg))) {
          index += 1;
          if (name === "nice" && arg === "-n") index += 1;
          if (name === "env" && (arg === "-u" || arg === "-C")) index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (name === "timeout") {
      index += 1;
      while (index < tokens.length && tokens[index]!.startsWith("-")) {
        const flag = tokens[index]!;
        index += 1;
        if (flag === "-k" || flag === "-s") index += 1;
      }
      // Skip duration operand.
      if (index < tokens.length) index += 1;
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

function expandShortFlags(args: ReadonlyArray<string>): {
  readonly flags: Set<string>;
  readonly operands: Array<string>;
} {
  const flags = new Set<string>();
  const operands: Array<string> = [];
  let endOfFlags = false;
  for (const arg of args) {
    if (endOfFlags) {
      operands.push(arg);
      continue;
    }
    if (arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (arg.startsWith("--")) {
      flags.add(arg);
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      for (const ch of arg.slice(1)) {
        flags.add(`-${ch}`);
      }
      continue;
    }
    operands.push(arg);
  }
  return { flags, operands };
}

function isProtectedPath(rawTarget: string, homeDir: string): boolean {
  const trimmed = rawTarget.trim();
  if (
    trimmed === "" ||
    trimmed === "." ||
    trimmed === "./" ||
    trimmed === ".." ||
    trimmed === "../"
  ) {
    return true;
  }
  if (/^\.\.(?:\/\.\.)*\/?$/.test(trimmed)) return true;
  if (trimmed === "*" || trimmed === "./*" || trimmed === "/*") return true;
  if (
    trimmed === "~" ||
    trimmed === "~/" ||
    trimmed === "~/*" ||
    trimmed === "$HOME" ||
    trimmed === "${HOME}" ||
    trimmed === "$HOME/" ||
    trimmed === "${HOME}/" ||
    trimmed === "$HOME/*" ||
    trimmed === "${HOME}/*"
  ) {
    return true;
  }
  // Standalone variable like `$DIR` or `${TARGET}` cannot be proven safe statically.
  if (/^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})\/?\*?$/.test(trimmed)) {
    return true;
  }

  const normalized = trimmed.replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  if (PROTECTED_SYSTEM_PATHS.has(normalized.toLowerCase())) return true;
  if (/^\/(?:tmp|private\/tmp)\/\*$/i.test(normalized)) return true;
  if (homeDir && normalized === homeDir.replace(/\/+$/, "")) return true;
  return false;
}

function resolveTargetPath(
  rawTarget: string,
  options: DestructiveGuardEvalOptions,
  homeDir: string,
): string | null {
  const trimmed = rawTarget.trim();
  if (trimmed === "") return null;
  let expanded = trimmed;
  if (expanded === "~") expanded = homeDir;
  else if (expanded.startsWith("~/")) expanded = posixJoin(homeDir, expanded.slice(2));
  else if (expanded === "$HOME" || expanded === "${HOME}") expanded = homeDir;
  else if (expanded.startsWith("$HOME/")) expanded = posixJoin(homeDir, expanded.slice(6));
  else if (expanded.startsWith("${HOME}/")) {
    expanded = posixJoin(homeDir, expanded.slice(8));
  } else if (expanded.startsWith("$PWD/")) {
    const base = options.cwd ?? options.workspaceRoot;
    if (!base) return null;
    expanded = posixJoin(base, expanded.slice(5));
  }
  if (expanded.includes("$")) return null;
  const base = options.cwd ?? options.workspaceRoot;
  if (expanded.startsWith("/")) {
    return posixNormalize(expanded);
  }
  if (!base) return null;
  return posixResolve(base, expanded);
}

function isWithinDirectory(candidate: string, root: string): boolean {
  const normRoot = posixNormalize(root).replace(/\/+$/, "") || "/";
  const normCandidate = posixNormalize(candidate).replace(/\/+$/, "") || "/";
  if (normCandidate === normRoot) return false;
  return normCandidate.startsWith(`${normRoot}/`);
}

function isSafeTmpSubpath(resolvedPath: string): boolean {
  const norm = posixNormalize(resolvedPath).replace(/\/+$/, "");
  for (const tmpRoot of ["/tmp", "/private/tmp", NodeOS.tmpdir().replace(/\/+$/, "")]) {
    if (!tmpRoot) continue;
    if (norm.startsWith(`${tmpRoot}/`) && norm.slice(tmpRoot.length + 1) !== "*") {
      return true;
    }
  }
  return false;
}

function evaluateRmSegment(
  args: ReadonlyArray<string>,
  segment: string,
  options: DestructiveGuardEvalOptions,
  homeDir: string,
): DestructiveGuardDecision {
  const { flags, operands } = expandShortFlags(args);
  const recursive = flags.has("-r") || flags.has("-R") || flags.has("--recursive");
  const noPreserveRoot = flags.has("--no-preserve-root");

  if (noPreserveRoot) {
    return block(
      "rm_recursive_dangerous_target",
      segment,
      "Recursive rm with --no-preserve-root is forbidden.",
    );
  }
  if (!recursive) return ALLOW_DECISION;

  const workspaceRoot = options.workspaceRoot ?? options.cwd ?? null;
  for (const operand of operands) {
    if (isProtectedPath(operand, homeDir)) {
      return block(
        "rm_recursive_dangerous_target",
        segment,
        `Recursive deletion targeting '${operand}' is forbidden without explicit user confirmation.`,
      );
    }
    const resolved = resolveTargetPath(operand, options, homeDir);
    if (resolved !== null) {
      const normalized = resolved.replace(/\/+$/, "") || "/";
      if (
        PROTECTED_SYSTEM_PATHS.has(normalized.toLowerCase()) ||
        normalized === homeDir.replace(/\/+$/, "")
      ) {
        return block(
          "rm_recursive_dangerous_target",
          segment,
          `Recursive deletion targeting protected path '${normalized}' is forbidden.`,
        );
      }
      if (workspaceRoot !== null) {
        const normRoot = posixNormalize(workspaceRoot).replace(/\/+$/, "") || "/";
        if (normalized === normRoot || isWithinDirectory(normRoot, normalized)) {
          return block(
            "rm_recursive_outside_workspace",
            segment,
            `Recursive deletion would remove the project root or an ancestor directory ('${normalized}').`,
          );
        }
        if (!isWithinDirectory(normalized, normRoot) && !isSafeTmpSubpath(normalized)) {
          return block(
            "rm_recursive_outside_workspace",
            segment,
            `Recursive deletion outside the active workspace ('${normalized}') is forbidden in unattended/bot execution.`,
          );
        }
      } else if (operand.startsWith("/") && !isSafeTmpSubpath(normalized)) {
        return block(
          "rm_recursive_outside_workspace",
          segment,
          `Recursive deletion of absolute path '${normalized}' is forbidden without explicit user confirmation.`,
        );
      }
    } else if (
      operand.startsWith("/") ||
      operand.startsWith("~") ||
      operand.includes("..") ||
      operand.includes("$")
    ) {
      return block(
        "rm_recursive_outside_workspace",
        segment,
        `Recursive deletion targeting '${operand}' cannot be proven inside the workspace.`,
      );
    }
  }
  return ALLOW_DECISION;
}

function isProtectedBranchRef(refSpec: string): boolean {
  const cleaned = refSpec.replace(/^\+/, "").trim();
  if (cleaned === "") return false;
  const target = cleaned.includes(":") ? cleaned.slice(cleaned.indexOf(":") + 1) : cleaned;
  const branch = target
    .replace(/^refs\/heads\//, "")
    .replace(/^origin\//, "")
    .trim();
  return PROTECTED_BRANCH_NAMES.has(branch);
}

function evaluateGitSegment(
  args: ReadonlyArray<string>,
  segment: string,
  options: DestructiveGuardEvalOptions,
): DestructiveGuardDecision {
  let index = 0;
  while (index < args.length) {
    const token = args[index]!;
    if (!token.startsWith("-")) break;
    if (GIT_GLOBAL_FLAGS_WITH_VALUE.has(token)) {
      index += 2;
      continue;
    }
    index += 1;
  }
  const subcommand = args[index]?.toLowerCase();
  const subArgs = args.slice(index + 1);
  if (!subcommand) return ALLOW_DECISION;

  if (subcommand === "clean") {
    const { flags } = expandShortFlags(subArgs);
    const isDryRun = flags.has("-n") || flags.has("--dry-run");
    const isForce = flags.has("-f") || flags.has("--force");
    if (isForce && !isDryRun) {
      return block(
        "git_clean_force",
        segment,
        "git clean -f permanently deletes untracked files and is forbidden without explicit user confirmation.",
      );
    }
    return ALLOW_DECISION;
  }

  if (subcommand === "reset") {
    if (subArgs.includes("--hard")) {
      return block(
        "git_reset_hard",
        segment,
        "git reset --hard discards uncommitted work permanently and is forbidden without explicit user confirmation.",
      );
    }
    return ALLOW_DECISION;
  }

  if (subcommand === "push") {
    const { flags, operands } = expandShortFlags(subArgs);
    const hasForceFlag =
      flags.has("-f") ||
      flags.has("--force") ||
      flags.has("--force-with-lease") ||
      Array.from(flags).some((flag) => flag.startsWith("--force-with-lease=")) ||
      flags.has("--force-if-includes");
    const refSpecs = operands.slice(1);
    const hasPlusRefspec = operands.some((operand) => operand.startsWith("+"));

    if (hasPlusRefspec) {
      const plusProtected = operands.some(
        (operand) => operand.startsWith("+") && isProtectedBranchRef(operand),
      );
      if (plusProtected) {
        return block(
          "git_push_force_protected_branch",
          segment,
          "Force-pushing (+) to main/master is forbidden without explicit user confirmation.",
        );
      }
    }

    if (hasForceFlag) {
      if (refSpecs.some((spec) => isProtectedBranchRef(spec))) {
        return block(
          "git_push_force_protected_branch",
          segment,
          "Force-pushing to main/master is forbidden without explicit user confirmation.",
        );
      }
      if (
        refSpecs.length === 0 &&
        (options.currentBranch === undefined ||
          PROTECTED_BRANCH_NAMES.has(options.currentBranch.toLowerCase()))
      ) {
        return block(
          "git_push_force_protected_branch",
          segment,
          "Force-pushing without an explicit non-protected target branch is forbidden in unattended/bot execution.",
        );
      }
    }
    return ALLOW_DECISION;
  }

  return ALLOW_DECISION;
}

function evaluateFindSegment(
  args: ReadonlyArray<string>,
  segment: string,
): DestructiveGuardDecision {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "-delete") {
      return block(
        "find_delete",
        segment,
        "find -delete permanently removes matched files and is forbidden without explicit user confirmation.",
      );
    }
    if (token === "-exec" || token === "-execdir") {
      const execCmd = args[i + 1];
      if (execCmd && normalizeBinaryName(execCmd) === "rm") {
        const execArgs: Array<string> = [];
        for (let j = i + 2; j < args.length; j += 1) {
          if (args[j] === ";" || args[j] === "+") break;
          execArgs.push(args[j]!);
        }
        const { flags } = expandShortFlags(execArgs);
        if (flags.has("-r") || flags.has("-R") || flags.has("--recursive") || flags.has("-f")) {
          return block(
            "find_delete",
            segment,
            "find -exec rm is forbidden without explicit user confirmation.",
          );
        }
      }
    }
  }
  return ALLOW_DECISION;
}

function evaluateXargsSegment(
  args: ReadonlyArray<string>,
  segment: string,
): DestructiveGuardDecision {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token.startsWith("-")) {
      if (
        token === "-I" ||
        token === "-n" ||
        token === "-L" ||
        token === "-P" ||
        token === "-d" ||
        token === "-E"
      ) {
        i += 1;
      }
      continue;
    }
    if (normalizeBinaryName(token) === "rm") {
      const { flags } = expandShortFlags(args.slice(i + 1));
      if (flags.has("-r") || flags.has("-R") || flags.has("--recursive") || flags.has("-f")) {
        return block(
          "xargs_destructive_rm",
          segment,
          "Piping into xargs rm with recursive/force flags is forbidden without explicit user confirmation.",
        );
      }
    }
    break;
  }
  return ALLOW_DECISION;
}

function evaluateDiskOrChmodSegment(
  binary: string,
  args: ReadonlyArray<string>,
  segment: string,
  homeDir: string,
): DestructiveGuardDecision {
  if (
    binary === "mkfs" ||
    binary.startsWith("mkfs.") ||
    binary === "fdisk" ||
    binary === "parted" ||
    binary === "wipefs" ||
    binary === "shred" ||
    binary === "srm"
  ) {
    return block(
      "disk_wipe_mkfs_dd",
      segment,
      `Destructive disk/wipe command '${binary}' is forbidden in unattended/bot execution.`,
    );
  }
  if (binary === "diskutil") {
    const sub = args[0]?.toLowerCase() ?? "";
    const second = args[1]?.toLowerCase() ?? "";
    if (
      DISKUTIL_DESTRUCTIVE_SUBCOMMANDS.has(sub) ||
      (sub === "apfs" && (second === "deletecontainer" || second === "deletevolume"))
    ) {
      return block(
        "disk_wipe_mkfs_dd",
        segment,
        `Destructive diskutil operation '${args.slice(0, 2).join(" ")}' is forbidden.`,
      );
    }
  }
  if (binary === "dd") {
    const ofArg = args.find((arg) => arg.startsWith("of="));
    if (ofArg !== undefined) {
      const target = ofArg.slice(3).trim();
      if (
        target.startsWith("/dev/") ||
        isProtectedPath(target, homeDir) ||
        target.startsWith("/System") ||
        target.startsWith("/etc")
      ) {
        return block(
          "disk_wipe_mkfs_dd",
          segment,
          `dd writing to '${target}' is forbidden in unattended/bot execution.`,
        );
      }
    }
  }
  if (binary === "chmod" || binary === "chown") {
    const { flags, operands } = expandShortFlags(args);
    const recursive = flags.has("-R") || flags.has("--recursive");
    if (recursive) {
      // First operand is mode/owner; remaining operands are target paths.
      for (const target of operands.slice(1)) {
        if (isProtectedPath(target, homeDir)) {
          return block(
            "chmod_chown_root_recursive",
            segment,
            `Recursive ${binary} on protected target '${target}' is forbidden.`,
          );
        }
      }
    }
  }
  return ALLOW_DECISION;
}

function evaluateSegment(
  segment: string,
  options: DestructiveGuardEvalOptions,
  homeDir: string,
  depth: number,
): DestructiveGuardDecision {
  if (depth > 6) return ALLOW_DECISION;

  // Catch direct raw device redirections like `cat foo > /dev/disk0` or `echo x > /dev/sda`.
  if (
    /(?:^|\s)>>?\s*\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|rdisk\d+|disk\d+)/i.test(
      segment,
    )
  ) {
    return block(
      "disk_wipe_mkfs_dd",
      segment,
      "Redirecting output directly to a raw block device is forbidden.",
    );
  }

  // Strip outer subshell parentheses or brace groups `( ... )` / `{ ...; }` and re-evaluate.
  const trimmed = segment.trim();
  if (
    (trimmed.startsWith("(") && trimmed.endsWith(")")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}"))
  ) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner !== "") {
      const innerVerdict = evaluateCommandInternal(inner, options, homeDir, depth + 1);
      if (innerVerdict.blocked) return innerVerdict;
    }
  }

  // Inspect command substitutions `$(...)` and `` `...` `` before evaluating the outer command.
  for (const nested of extractNestedShellSubstitutions(segment)) {
    const nestedVerdict = evaluateCommandInternal(nested, options, homeDir, depth + 1);
    if (nestedVerdict.blocked) return nestedVerdict;
  }

  const rawTokens = tokenizeSegment(segment);
  const tokens = stripLeadingWrappers(rawTokens);
  if (tokens.length === 0) return ALLOW_DECISION;

  const binary = normalizeBinaryName(tokens[0]!);
  const args = tokens.slice(1);

  if (binary === "eval") {
    const joined = args.join(" ").trim();
    if (joined !== "") {
      return evaluateCommandInternal(joined, options, homeDir, depth + 1);
    }
    return ALLOW_DECISION;
  }

  if (SHELL_INTERPRETERS.has(binary)) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === "-c" || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
        const inlineScript = args[i + 1];
        if (inlineScript !== undefined) {
          return evaluateCommandInternal(inlineScript, options, homeDir, depth + 1);
        }
      }
    }
    return ALLOW_DECISION;
  }

  if (binary === "rm") {
    return evaluateRmSegment(args, segment, options, homeDir);
  }
  if (binary === "git") {
    return evaluateGitSegment(args, segment, options);
  }
  if (binary === "find") {
    return evaluateFindSegment(args, segment);
  }
  if (binary === "xargs") {
    return evaluateXargsSegment(args, segment);
  }
  return evaluateDiskOrChmodSegment(binary, args, segment, homeDir);
}

function evaluateCommandInternal(
  command: string,
  options: DestructiveGuardEvalOptions,
  homeDir: string,
  depth: number,
): DestructiveGuardDecision {
  for (const segment of splitTopLevelSegments(command)) {
    const verdict = evaluateSegment(segment, options, homeDir, depth);
    if (verdict.blocked) return verdict;
  }
  return ALLOW_DECISION;
}

export function evaluateDestructiveCommand(
  command: string,
  options: DestructiveGuardEvalOptions = {},
): DestructiveGuardDecision {
  if (command.trim() === "") return ALLOW_DECISION;
  const homeDir = options.homeDir ?? NodeOS.homedir();
  return evaluateCommandInternal(command, options, homeDir, 0);
}

const SCHEDULED_TASK_NOTE_PREFIX = /^\[Snow Code: scheduled task /u;

export function destructiveGuardContextFromTurn(input: {
  readonly threadTags?: ReadonlyArray<string> | undefined;
  readonly isSubagent?: boolean | undefined;
  readonly hasBotTools?: boolean | undefined;
  readonly messageId?: string | undefined;
  readonly messageText?: string | undefined;
}): DestructiveGuardContext {
  const scheduledTaskId =
    input.messageId?.startsWith("scheduled-task-message:") === true
      ? input.messageId
      : input.messageText !== undefined && SCHEDULED_TASK_NOTE_PREFIX.test(input.messageText)
        ? "scheduled-task"
        : undefined;
  return {
    threadTags: input.threadTags,
    isBotThread: input.hasBotTools === true || botIdFromThreadTags(input.threadTags) !== undefined,
    isSubagent: input.isSubagent,
    scheduledTaskId,
  };
}

export function checkToolCallDestructiveGuard(input: {
  readonly context: DestructiveGuardContext;
  readonly toolName?: string | undefined;
  readonly requestKind?: string | undefined;
  readonly toolInput?: unknown;
  readonly command?: string | undefined;
  readonly evalOptions?: DestructiveGuardEvalOptions | undefined;
}): DestructiveGuardDecision {
  if (!isDestructiveGuardContext(input.context)) return ALLOW_DECISION;
  if (!isShellToolInvocation({ toolName: input.toolName, requestKind: input.requestKind })) {
    return ALLOW_DECISION;
  }
  const command = input.command ?? extractShellCommandText(input.toolInput);
  if (command === undefined) return ALLOW_DECISION;
  return evaluateDestructiveCommand(command, input.evalOptions);
}

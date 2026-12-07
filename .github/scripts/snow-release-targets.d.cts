export type ReleaseTargetGroup = "all" | "desktop-cli" | "mobile" | "ios" | "android";

export const VALID_RELEASE_TARGETS: readonly ReleaseTargetGroup[];

export interface ResolveReleaseTargetsInput {
  readonly eventName?: string;
  readonly targets?: string;
  readonly skipMobile?: boolean | string;
}

export interface ResolvedReleaseTargets {
  readonly targets: ReleaseTargetGroup;
  readonly buildDesktopCli: boolean;
  readonly buildAndroid: boolean;
  readonly buildIos: boolean;
}

export interface Sha256Update {
  readonly filename: string;
  readonly sha256: string;
}

export function resolveReleaseTargets(input?: ResolveReleaseTargetsInput): ResolvedReleaseTargets;

export function parseSha256Sums(text: string): Map<string, string>;

export function formatSha256Sums(entries: Map<string, string>): string;

export function mergeSha256Sums(
  existingText: string,
  updates: ReadonlyArray<Sha256Update> | Readonly<Record<string, string>>,
): string;

export function renderReleaseNotes(input: {
  readonly tag: string;
  readonly sha: string;
  readonly assetNames: ReadonlyArray<string>;
  readonly macosSigned?: boolean;
  readonly macosNotarized?: boolean;
}): string;

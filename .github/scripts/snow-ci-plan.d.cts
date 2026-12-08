interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly hasTest: boolean;
  readonly deps: ReadonlyArray<string>;
}

export function readWorkspace(): Array<WorkspacePackage>;

export function planSnowCi(
  files: ReadonlyArray<string> | null,
  packages: ReadonlyArray<WorkspacePackage>,
  full: boolean,
): {
  affected: Array<string>;
  outputs: {
    typecheck: boolean;
    build: boolean;
    desktop_launch: boolean;
    test: boolean;
    test_packages: string;
    test_web: boolean;
    test_mobile: boolean;
    test_client_runtime: boolean;
    test_oxlint: boolean;
    test_server: boolean;
    rust: boolean;
    release_smoke: boolean;
    mobile_native: boolean;
    fast_path: boolean;
    i18n: boolean;
    knip: boolean;
    graphql_github: boolean;
    graphql_server: boolean;
    graphql_linear: boolean;
    need_electron: boolean;
    build_exe: boolean;
    typecheck_packages: string;
  };
};

# Snow CI

Snow Code is public, so GitHub-hosted runners cost nothing. The full suite runs there. Local work runs only a fast check.

| Who                     | Runs                                                                              | When                        |
| ----------------------- | --------------------------------------------------------------------------------- | --------------------------- |
| You or an agent         | `node scripts/snow-fast-check.ts`                                                 | Before every push           |
| Snow CI (`snow-ci.yml`) | Lint, knip, typecheck, build, desktop launch, all tests, Rust, mobile native lint | Every push and pull request |
| `snow-release.yml`      | Desktop, mobile and CLI packages                                                  | Releases only               |

Upstream's `ci.yml` and `windows-tests.yml` stay in the tree so upstream merges apply cleanly. Both are disabled in this repository: they need Blacksmith runners and T3 secrets. Do not run `vp run check:changed` locally before a push. It takes about 25 minutes on one Mac, and Snow CI covers it.

## The fast check

```sh
node scripts/snow-fast-check.ts            # changes since the closest merge base with a remote main
node scripts/snow-fast-check.ts <ref>      # changes since the merge base with <ref>
node scripts/snow-fast-check.ts --merge    # only what a merge changed beyond both parents
```

It formats and lints the changed files. It checks generated GraphQL when its sources changed. It typechecks the packages that own a changed file, but not their dependents. It runs at most 15 test files beside the changed files. At most 3 steps run at once, because other sessions share the machine.

The whole run has a 120 s wall budget. A step still running at the budget is stopped and reported `DEFERRED → CI`, with exit code 0. A deferred step is unchecked, not passed. The summary ends with what Snow CI will cover for the change.

`--merge` uses `git diff-tree -c` on a merge commit, so it lists conflict resolutions and fork-side edits, not upstream's own changes. Before the merge is committed, it lists unmerged files and files whose index differs from both `HEAD` and `MERGE_HEAD`.

## Which jobs run

The `changes` job maps the diff to jobs with `.github/scripts/ci-changes.cjs`, the same mapping upstream uses.

- `main` and `sync/**` run every Linux job.
- Other branches diff against their merge base with `main` and run only affected jobs. A change to `snow-ci.yml` runs every Linux job.
- A manual run (`gh workflow run "Snow CI" -R Snowyyyyyy1/snow-code --ref <branch>`) runs every job, mobile native lint included.

`Snow Check` is the one required check. It fails when any job fails or is cancelled, or skips although `changes` asked for it.

There is no Release Smoke job. `scripts/release-smoke.ts` tests upstream's `release.yml`, which this fork deleted.

Only pushes to `main` and `sync/**` save caches: the Vite+ task cache, the Vitest module cache, the knip cache and Rust builds. Other branches restore `main`'s entries and never evict them.

## Release caches

`snow-release.yml` keeps three compiler caches. Only `main` and `snw-v*` tags write them.

| Cache                                          | Size    | Keyed by                     |
| ---------------------------------------------- | ------- | ---------------------------- |
| Xcode compilation cache (iOS, Swift and clang) | ~1.2 GB | `Podfile.lock`               |
| Gradle build cache (Android)                   | ~150 MB | `pnpm-lock.yaml` and the SHA |
| ccache for the NDK (Android)                   | ~130 MB | `pnpm-lock.yaml`             |

GitHub scopes a tag's caches to that tag, so the next release cannot read them. A release reads warm caches only after a build-only run on `main` saved them: `gh workflow run snow-release.yml -R Snowyyyyyy1/snow-code --ref main`. Without one, the mobile jobs build cold.

All caches share the repository's 10 GB, and GitHub evicts the least recently used. setup-gradle's own cache stays off: it saved 2.4 GB of downloaded dependencies and evicted `main`'s other caches.

## Upstream sync

1. In a side worktree, with `rerere` on: `git merge upstream/main`. Resolve conflicts.
2. `node scripts/snow-fast-check.ts --merge`.
3. `git push origin HEAD:sync/upstream-$(date +%Y%m%d-%H%M)`.
4. Wait for Snow CI to pass on that SHA.
5. Check `git merge-base --is-ancestor origin/main <sha>`, then fast-forward: `git push origin <sha>:main`. Never force-push `main`.

In zsh, quote a refspec built from a variable: `git push origin "${sha}:refs/heads/main"`. Unquoted, zsh reads `:r` in `$sha:refs/...` as a history modifier and git receives a broken refspec.

If `main` moved during the run, merge again on the sync branch and repeat from step 2.

## Landing commits on main

`main` has a ruleset: the `Snow Check` status must have passed on the exact SHA, force-pushes and deletion are blocked, and admins can bypass only by merging a pull request. Every change, sync or not, lands the same way:

1. Commit on a branch based on the current `origin/main`, and run `node scripts/snow-fast-check.ts`.
2. Push the branch, for example `git push origin HEAD:ci/<topic>`.
3. Wait for Snow CI to pass on that SHA.
4. `git fetch origin`, check `git merge-base --is-ancestor origin/main <sha>`, then `git push origin "${sha}:refs/heads/main"`. GitHub accepts the push because `Snow Check` already passed on the SHA, even though it ran on another branch.

A SHA with no passing `Snow Check` is rejected, and so is a non-fast-forward push. If `main` moved, merge `origin/main` into the branch and start again from step 1.

Do not start a manual run on a branch while its push-triggered run is still going. Both share the concurrency group `snow-ci-<ref>`, which cancels the running one on every branch but `main`, and the cancelled run leaves a failed `Snow Check` on that SHA. Before landing, rerun the cancelled run, or land from the push-triggered run alone.

## Reading results

`gh` may default to upstream's repository in this checkout, so pass `-R Snowyyyyyy1/snow-code`.

```sh
gh run list -R Snowyyyyyy1/snow-code --workflow "Snow CI" --commit <sha>
gh run view -R Snowyyyyyy1/snow-code <run-id>              # job list and conclusions
gh run view -R Snowyyyyyy1/snow-code <run-id> --log-failed # logs of the failed steps
```

Server test shards print task-cache hits. `--verify-hits 1` reruns one replayed file per shard to prove the cache is sound.

# Merge and deploy autonomy

**Owner directive (2026-11-29), standing until revoked:** pull requests to `main` merge without human approval once every
required check passes, and every green commit on `main` deploys to the production VPS without human approval.

```
agent opens PR ─▶ CI (verify, docker, smoke, browser) ─▶ native auto-merge ─▶ push CI on main ─▶ autopilot deploys
                         │ any check fails                                          │ release.sh fails
                         ▼                                                          ▼
                    no merge                                          automatic rollback + commit status + issue
```

## What enforces what

| Concern | Where | Setting |
|---|---|---|
| Required checks before merge | branch protection on `main` | `verify`, `docker`, `smoke`, `browser`; strict (up to date); enforced for admins |
| Human review | branch protection on `main` | **none required** (removed 2026-11-29) |
| Conversation resolution | branch protection on `main` | required — an unresolved review thread holds the merge |
| Force push / deletion of `main` | branch protection | blocked |
| Auto-merge | repository setting | `allow_auto_merge = true`; merge commits |
| Deployment approval | `production` environment | **no required reviewers**; deployment branch policy `main` only |
| Who turns auto-merge on | host autopilot | eligible PRs only (below) |
| Deploy | host autopilot → `scripts/deploy/release.sh` | backup, build at sha, migrate, health, verify, rollback on failure |
| Overlapping deploys | host lock `/run/lock/sentinel-production-deploy.lock` | taken by the autopilot and by the CI SSH deploy job |

## The autopilot

`scripts/deploy/autopilot.sh`, installed by `scripts/deploy/install-autopilot.sh` to
`/usr/local/lib/sentinel-autopilot/` and run by `sentinel-autopilot.timer` every 2 minutes (one instance at a time).
Configuration: `/etc/sentinel-autopilot.env` (template: `deploy/autopilot/sentinel-autopilot.env.example`).
State and deploy logs: `/var/lib/sentinel-autopilot/`. Journal: `journalctl -u sentinel-autopilot`.

Each cycle:

1. **Merge.** For each open PR into an allowed base it enables native auto-merge when the PR is eligible, and disables
   it when a PR stops being eligible. A PR behind `main` gets its branch updated (once per head) so CI re-runs.
   GitHub performs the merge only when every required check is green.
2. **Drift.** If `main` requires an approving review again, or `production` regains a required-reviewer rule, it opens
   an issue. It never reverts the setting: re-adding a gate is a legitimate way to take autonomy back.
3. **Deploy.** If `origin/main` is not what the app container runs, and the `verify`, `docker`, `smoke`, `browser`
   and `deploy-gate` check runs on that exact commit all succeeded, it runs that commit's own `release.sh deploy`.
   It posts a `sentinel/production-deploy` commit status (pending → success/failure). A commit whose checks failed is
   deployed if a re-run of those checks passes; a commit whose deploy failed (and rolled back) is not retried. Under `MIN_FREE_GB` free it first prunes unused Docker build
   cache older than `BUILD_CACHE_PRUNE_AGE` (72h; build cache only — never images, which hold rollback snapshots, nor
   volumes or backups), then waits and opens one issue if space is still short.

### Eligible pull requests

- same repository (fork PRs never — the repository is public);
- not a draft;
- author in `TRUSTED_AUTHORS` (`Rustyadj`, which is how Claude Code and Codex sessions open PRs here, plus the
  Copilot, Codex and Claude GitHub apps);
- no `hold` or `no-automerge` label;
- opened after `AUTOMERGE_CUTOFF`, or labelled `automerge`. PRs open when autonomy was switched on (#17–#84) are
  not swept in automatically.

A base other than `main` is allowed only when listed in `AUTOMERGE_BASES` **and** it has required status checks;
otherwise auto-merge would merge immediately, so the autopilot skips it.

### Identity and permissions

The autopilot uses root's `gh` login on the host (the owner, scopes `repo`, `workflow`). It needs: pull requests
read/write (auto-merge, update branch), contents read, commit statuses write, issues write, and read access to branch
protection and environments (admin). Auto-merge enabled under a user identity makes the merge trigger the push CI on
`main`; enabled with `GITHUB_TOKEN` it would not, and nothing would deploy. No production credential is stored in GitHub.
To narrow it, replace the login with a fine-grained token limited to this repository with those permissions.

## Revoking or pausing

| Goal | Action |
|---|---|
| Pause everything | `AUTOPILOT_ENABLED=false` in `/etc/sentinel-autopilot.env` (also disarms queued auto-merges) |
| Stop deploying, keep merging | `AUTODEPLOY_ENABLED=false` |
| Stop merging, keep deploying | `AUTOMERGE_ENABLED=false` (disarms queued auto-merges on the next cycle) |
| Hold one PR | label it `hold` |
| Remove entirely | `systemctl disable --now sentinel-autopilot.timer` |
| Restore human review | re-add a required review on `main` (the drift issue will fire; disable the autopilot too) |

## Restoring this configuration

```bash
R=Rustyadj/Sentinel
gh api -X PATCH repos/$R -F allow_auto_merge=true
gh api -X DELETE repos/$R/branches/main/protection/required_pull_request_reviews
gh api -X PUT repos/$R/environments/production --input - <<'JSON'
{"reviewers": [], "wait_timer": 0, "deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
JSON
sudo scripts/deploy/install-autopilot.sh
```

## Rules for future changes

- Do not add `required_reviewers`, `wait_timer` or a manual-approval step to the `production` environment or to
  `.github/workflows/*`; do not reintroduce `required_pull_request_reviews` on `main`. The drift check reports it.
- Keep the required check names (`verify`, `docker`, `smoke`, `browser`) stable, or update branch protection and
  `REQUIRED_CHECKS` in the same change — a renamed check that is still "required" blocks every merge.
- `release.sh` is streamed from the commit being deployed, so changing it changes the next deploy. Changing
  `autopilot.sh` takes effect only after `install-autopilot.sh` runs on the host.

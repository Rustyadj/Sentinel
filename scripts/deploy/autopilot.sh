#!/usr/bin/env bash
# Sentinel autopilot — the owner-authorized merge-and-deploy controller (docs/AUTOMATION.md).
#
# Runs on the production host from a systemd timer, every couple of minutes, one instance at a time:
#
#   1. merge:  turn on GitHub's native auto-merge for every ELIGIBLE open pull request, and bring a behind
#              branch up to date so its checks re-run. GitHub itself merges once every required check passes;
#              a failing check means no merge. Nothing here merges a PR directly.
#   2. deploy: when origin/main is not what production runs and every required check on that exact commit
#              succeeded, run that commit's own scripts/deploy/release.sh (backup, build, migrate, health, verify,
#              automatic rollback). Each outcome is posted as a commit status; a failure also opens an issue.
#   3. drift:  if a human-approval gate reappears on main or the production environment, open an issue. It is
#              reported, never reverted: re-adding a gate is how the owner can take the autonomy back.
#
# Credentials: the host's `gh` login (the owner's identity). Merges enabled under it trigger the push CI on main,
# which GITHUB_TOKEN-enabled merges would not. No production credential is stored in GitHub.
#
# Revoke: AUTOPILOT_ENABLED=false in /etc/sentinel-autopilot.env, or `systemctl disable --now sentinel-autopilot.timer`.
set -Eeuo pipefail
umask 077

CONFIG="${SENTINEL_AUTOPILOT_CONFIG:-/etc/sentinel-autopilot.env}"
# shellcheck disable=SC1090
[ -r "$CONFIG" ] && . "$CONFIG"

AUTOPILOT_ENABLED="${AUTOPILOT_ENABLED:-false}"
AUTOMERGE_ENABLED="${AUTOMERGE_ENABLED:-true}"
AUTODEPLOY_ENABLED="${AUTODEPLOY_ENABLED:-true}"
REPO="${SENTINEL_REPO:-Rustyadj/Sentinel}"
APP_DIR="${APP_DIR:-/opt/sentinel-os}"
STATE_DIR="${STATE_DIR:-/var/lib/sentinel-autopilot}"
LOCK="${SENTINEL_DEPLOY_LOCK:-/run/lock/sentinel-production-deploy.lock}"
# Bases auto-merge may target. Each must carry required status checks, or it is skipped (auto-merge on a base with
# no required checks would merge immediately).
AUTOMERGE_BASES="${AUTOMERGE_BASES:-main}"
# Same-repository PRs by these authors only. Fork PRs are never eligible: the repository is public.
TRUSTED_AUTHORS="${TRUSTED_AUTHORS:-Rustyadj Copilot app/copilot-swe-agent app/chatgpt-codex-connector app/claude}"
# PRs opened before this instant (the backlog that existed when autonomy was switched on) need the `automerge` label.
AUTOMERGE_CUTOFF="${AUTOMERGE_CUTOFF:-}"
HOLD_LABELS="${HOLD_LABELS:-hold no-automerge}"
REQUIRED_CHECKS="${REQUIRED_CHECKS:-verify docker smoke browser deploy-gate}"
MIN_FREE_GB="${MIN_FREE_GB:-10}"
# Below MIN_FREE_GB, unused Docker build cache older than this is pruned before giving up. Build cache only:
# never images (rollback snapshots are images), containers, volumes or backups. Empty disables it.
BUILD_CACHE_PRUNE_AGE="${BUILD_CACHE_PRUNE_AGE:-72h}"
STATUS_CONTEXT="sentinel/production-deploy"

log() { printf '[autopilot] %s\n' "$*"; }

# Pausing must stop merges that are already queued, not only new ones: native auto-merge stays armed on GitHub
# after the switch flips, so every armed PR into an allowed base is disarmed while merging is off.
disarm_all() {
  local base num
  for base in $AUTOMERGE_BASES; do
    gh pr list -R "$REPO" --state open --base "$base" --limit 100 --json number,autoMergeRequest \
      --jq '.[] | select(.autoMergeRequest != null) | .number' |
    while read -r num; do
      if gh pr merge "$num" -R "$REPO" --disable-auto >/dev/null 2>&1; then log "#$num: auto-merge disabled (merging is paused)"
      else log "#$num: could not disable auto-merge"; fi
    done
  done
}

if [ "$AUTOPILOT_ENABLED" != true ]; then
  log "disabled (AUTOPILOT_ENABLED=$AUTOPILOT_ENABLED)"
  disarm_all
  exit 0
fi

mkdir -p "$STATE_DIR/failed" "$STATE_DIR/logs" "$STATE_DIR/notified" "$STATE_DIR/updated" "$(dirname "$LOCK")"
exec 9>"$LOCK"
flock -n 9 || { log "another merge/deploy holds $LOCK; skipping this cycle"; exit 0; }

contains() { local needle="$1"; shift; for x in $*; do [ "$x" = "$needle" ] && return 0; done; return 1; }

commit_status() {  # sha state description
  gh api -X POST "repos/$REPO/statuses/$1" -f state="$2" -f context="$STATUS_CONTEXT" -f description="$3" >/dev/null \
    || log "could not post commit status for ${1:0:7}"
}

open_issue_once() {  # key title body
  local key="$1"
  [ -e "$STATE_DIR/notified/$key" ] && return 0
  if gh issue create -R "$REPO" --title "$2" --body "$3" >/dev/null; then touch "$STATE_DIR/notified/$key"; else log "could not open issue: $2"; fi
}

# ---- 1. merge ------------------------------------------------------------------------------------------------------
merge_cycle() {
  local base
  for base in $AUTOMERGE_BASES; do
    if ! gh api "repos/$REPO/branches/$base/protection/required_status_checks" --jq '.contexts | length' 2>/dev/null | grep -qv '^0$'; then
      log "base '$base' has no required status checks; not auto-merging into it"
      continue
    fi
    gh pr list -R "$REPO" --state open --base "$base" --limit 100 \
      --json number,isDraft,isCrossRepository,author,labels,createdAt,autoMergeRequest,mergeStateStatus,headRefOid \
      --jq '.[] | [.number, .isDraft, .isCrossRepository, .author.login, ("," + ([.labels[].name] | join(",")) + ","), .createdAt,
                   (.autoMergeRequest != null), .mergeStateStatus, .headRefOid] | @tsv' |
    # Tab is IFS whitespace, so an empty field would collapse and shift the rest: labels is never empty (",a,b," / ",,").
    while IFS=$'\t' read -r num draft cross author labels created armed state head; do
      local why=""
      [ "$draft" = false ] || why="draft"
      [ "$cross" = false ] || why="from a fork"
      contains "$author" "$TRUSTED_AUTHORS" || why="${why:-author $author is not trusted}"
      for l in $HOLD_LABELS; do contains "$l" "${labels//,/ }" && why="${why:-labelled $l}"; done
      if [ -z "$why" ] && [ -n "$AUTOMERGE_CUTOFF" ] && [[ "$created" < "$AUTOMERGE_CUTOFF" ]] && ! contains automerge "${labels//,/ }"; then
        why="opened before autonomy was enabled; add the 'automerge' label to include it"
      fi
      if [ -n "$why" ]; then
        # A PR that stopped being eligible (draft again, held) loses auto-merge so it cannot slip through.
        if [ "$armed" = true ]; then gh pr merge "$num" -R "$REPO" --disable-auto >/dev/null 2>&1 && log "#$num: auto-merge disabled ($why)"; fi
        continue
      fi
      if [ "$armed" = false ]; then
        if gh pr merge "$num" -R "$REPO" --auto --merge >/dev/null 2>&1; then log "#$num: auto-merge enabled (merges when required checks pass)"
        else log "#$num: could not enable auto-merge (state $state)"; fi
      fi
      # strict status checks: a behind branch never merges on its own. Updating it under the owner's identity re-runs CI.
      if [ "$state" = BEHIND ] && [ ! -e "$STATE_DIR/updated/$head" ]; then
        touch "$STATE_DIR/updated/$head"
        gh api -X PUT "repos/$REPO/pulls/$num/update-branch" -f expected_head_sha="$head" >/dev/null 2>&1 \
          && log "#$num: behind $base; branch updated, checks re-running" || log "#$num: behind $base and could not be updated (conflict?)"
      fi
    done
  done
}

# ---- 2. deploy -----------------------------------------------------------------------------------------------------
running_commit() {
  local cid; cid="$(cd "$APP_DIR" && docker compose ps -q app 2>/dev/null | head -n1)"
  [ -n "$cid" ] || return 0
  docker inspect "$cid" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^SENTINEL_COMMIT=//p' | head -n1
}

# prints: success | pending | failure:<check>
checks_on() {
  local sha="$1" runs name conclusion
  runs="$(gh api "repos/$REPO/commits/$sha/check-runs?per_page=100" \
    --jq '.check_runs | sort_by(.started_at) | map({key: .name, value: (.conclusion // .status)}) | from_entries')"
  for name in $REQUIRED_CHECKS; do
    conclusion="$(jq -r --arg n "$name" '.[$n] // "missing"' <<<"$runs")"
    case "$conclusion" in
      success) ;;
      missing|queued|in_progress|pending|waiting|requested) echo pending; return ;;
      *) echo "failure:$name"; return ;;
    esac
  done
  echo success
}

deploy_cycle() {
  local target running result free_gb logf
  git -C "$APP_DIR" fetch --quiet --prune origin main
  target="$(git -C "$APP_DIR" rev-parse 'origin/main^{commit}')"
  running="$(running_commit)"
  [ "$target" != "$running" ] || return 0
  [ ! -e "$STATE_DIR/failed/$target" ] || return 0   # its deploy already failed and rolled back: wait for the next commit

  result="$(checks_on "$target")"
  case "$result" in
    pending) log "main ${target:0:7}: required checks still running"; return 0 ;;
    failure:*)
      # Not a permanent verdict: checks_on reads the latest run of each check, so a re-run that passes (a CI flake)
      # is deployed on a later cycle. The status is posted once per commit.
      if [ ! -e "$STATE_DIR/notified/checks-$target" ]; then
        commit_status "$target" failure "not deployed: required check '${result#failure:}' did not pass (re-run it to deploy)"
        touch "$STATE_DIR/notified/checks-$target"
      fi
      log "main ${target:0:7}: ${result#failure:} failed; not deploying"; return 0 ;;
  esac

  free_gb="$(df -BG --output=avail "$APP_DIR" | tail -1 | tr -dc 0-9)"
  if [ "${free_gb:-0}" -lt "$MIN_FREE_GB" ] && [ -n "$BUILD_CACHE_PRUNE_AGE" ]; then
    log "only ${free_gb}G free; pruning unused build cache older than $BUILD_CACHE_PRUNE_AGE"
    docker builder prune -f --filter "until=$BUILD_CACHE_PRUNE_AGE" 2>&1 | tail -n1 | sed 's/^/[autopilot] /' || log "build cache prune failed"
    free_gb="$(df -BG --output=avail "$APP_DIR" | tail -1 | tr -dc 0-9)"
    log "${free_gb}G free after pruning"
  fi
  if [ "${free_gb:-0}" -lt "$MIN_FREE_GB" ]; then
    commit_status "$target" pending "waiting: only ${free_gb}G free on the host (needs ${MIN_FREE_GB}G)"
    open_issue_once "disk-$target" "Autopilot: deploy of ${target:0:7} waiting for disk space" \
      "Only ${free_gb}G is free on the production host; a release needs at least ${MIN_FREE_GB}G for the build, backup and rollback snapshot. Unused build cache older than ${BUILD_CACHE_PRUNE_AGE:-(disabled)} was already pruned. Free space (old images, release backups) and the autopilot retries on its next cycle."
    log "main ${target:0:7}: only ${free_gb}G free; waiting"; return 0
  fi

  logf="$STATE_DIR/logs/$(date -u +%Y%m%dT%H%M%SZ)-$target.log"
  log "deploying ${target:0:7} (running ${running:0:7}); log $logf"
  commit_status "$target" pending "deploying to production"
  if (cd "$APP_DIR" && git show "$target:scripts/deploy/release.sh" | APP_DIR="$APP_DIR" bash -s -- deploy "$target") >"$logf" 2>&1; then
    commit_status "$target" success "deployed and verified on production"
    log "deployed ${target:0:7}"
  else
    touch "$STATE_DIR/failed/$target"
    commit_status "$target" failure "deploy failed; release.sh rolled back (host log: $logf)"
    # The repository is public: the issue names the host log, it never quotes it.
    open_issue_once "deploy-$target" "Autopilot: production deploy of ${target:0:7} failed" \
      "Automatic deployment of $target failed and \`release.sh\` restored the previously running release (\`${running:-unknown}\`).

Host log: \`$logf\` — the last lines of \`release.sh\` there say whether the restore itself succeeded.

The autopilot will not retry this commit. The next commit on \`main\` is deployed normally."
    log "deploy of ${target:0:7} FAILED (see $logf)"
  fi
}

# ---- 3. drift ------------------------------------------------------------------------------------------------------
drift_cycle() {
  local reviews env_reviewers sig
  reviews="$(gh api "repos/$REPO/branches/main/protection" --jq '.required_pull_request_reviews.required_approving_review_count // 0' 2>/dev/null || echo unknown)"
  env_reviewers="$(gh api "repos/$REPO/environments/production" --jq '[.protection_rules[]? | select(.type=="required_reviewers")] | length' 2>/dev/null || echo unknown)"
  if [ "$reviews" != 0 ] || [ "$env_reviewers" != 0 ]; then
    sig="drift-reviews$reviews-env$env_reviewers"
    open_issue_once "$sig" "Autopilot: a human-approval gate is active again" \
      "The autonomy configuration in docs/AUTOMATION.md expects no required approvals. Current state: main requires **$reviews** approving review(s); the production environment has **$env_reviewers** required-reviewer rule(s).

If this was intentional (revoking autonomy), also set \`AUTOPILOT_ENABLED=false\` on the host. Otherwise remove the gate again (commands in docs/AUTOMATION.md). Until then, auto-merge waits for the approval."
    log "drift: reviews=$reviews env_reviewers=$env_reviewers"
  fi
}

# `if` rather than `&&`: a function called from an && list runs with set -e switched off.
if [ "$AUTOMERGE_ENABLED" = true ]; then merge_cycle; else disarm_all; fi
drift_cycle
if [ "$AUTODEPLOY_ENABLED" = true ]; then deploy_cycle; fi
exit 0

#!/bin/bash
# Prepare one worktree at one pushed commit, then start one campaign in it under a supervisor.
# Never prompts. Every step can be repeated until the campaign has started.
set -euo pipefail

readonly REPOSITORY="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
readonly TARGETS=(boltons dateutil more-itertools)

log() {
  printf '%s night-launch: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1"
  return 0
}
refuse() {
  log "REFUSED: $1" >&2
  exit 2
}
usage() {
  refuse "usage: night-launch.sh --campaign ID --commit SHA --worktree DIR [--exclude-from DIR]... [--dry-run]"
}

campaign=''
commit=''
worktree=''
dry_run=false
exclude=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      dry_run=true
      shift
      continue
      ;;
    --campaign | --commit | --worktree | --exclude-from)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || usage
      ;;
    *) usage ;;
  esac
  case "$1" in
    --campaign) campaign="$2" ;;
    --commit) commit="$2" ;;
    --worktree) worktree="$2" ;;
    *)
      [[ -d "$2/runs" ]] || refuse "no runs to exclude in $2"
      exclude+=(--exclude-from "$(cd "$2" && pwd -P)")
      ;;
  esac
  shift 2
done

[[ "$campaign" =~ ^[a-z][a-z0-9-]{0,24}$ ]] || refuse "--campaign must be a campaign ID"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || refuse "--commit must be a full commit SHA"
[[ "$worktree" == /* ]] || refuse "--worktree must be an absolute path"
case "$worktree/" in
  "$REPOSITORY"/*) refuse "--worktree must be outside the main checkout" ;;
  *) ;;
esac

readonly DATA="$worktree/.nightproof"
readonly EVENTS="$DATA/campaigns/$campaign/campaign-events.jsonl"
supervise=(npm run --silent target -- campaign supervise "$campaign" --start ${exclude[@]+"${exclude[@]}"})

if [[ "$dry_run" == true ]]; then
  log "dry run: arguments are valid; nothing was changed"
  log "campaign $campaign at $commit in $worktree"
  log "would run: ${supervise[*]}"
  log "monitor with: tail -n 20 -F $EVENTS"
  exit 0
fi

log "1/8 checking that $commit is origin/main"
remote="$(git -C "$REPOSITORY" ls-remote origin refs/heads/main | cut -f1)"
[[ "$remote" == "$commit" ]] || refuse "origin/main is $remote"
git -C "$REPOSITORY" cat-file -e "$commit^{commit}" || refuse "the commit is not available locally"
git -C "$REPOSITORY" cat-file -e "$commit:campaigns/$campaign.json" ||
  refuse "the commit has no campaign $campaign"

log "2/8 preparing the worktree"
if [[ -e "$worktree" ]]; then
  common="$(cd "$worktree" && cd "$(git rev-parse --git-common-dir)" && pwd -P)" ||
    refuse "$worktree is not a git worktree"
  [[ "$common" == "$(cd "$REPOSITORY/.git" && pwd -P)" ]] ||
    refuse "$worktree belongs to another repository"
  [[ "$(git -C "$worktree" rev-parse --show-toplevel)" == "$(cd "$worktree" && pwd -P)" ]] ||
    refuse "$worktree is not the top of a worktree"
  [[ "$(git -C "$worktree" rev-parse HEAD)" == "$commit" ]] ||
    refuse "$worktree is at another commit"
  [[ -z "$(git -C "$worktree" status --porcelain)" ]] || refuse "$worktree has changes"
else
  git -C "$REPOSITORY" worktree add --detach "$worktree" "$commit"
fi
cd "$worktree"
[[ ! -e "$DATA/campaigns/$campaign/campaign.json" ]] ||
  refuse "$campaign has already started; continue it with: npm run target -- campaign supervise $campaign"

log "3/8 installing locked dependencies"
installed="$worktree/node_modules/.nightproof-lock-sha256"
lock_hash="$(shasum -a 256 package-lock.json | cut -d' ' -f1)"
if [[ -f "$installed" && "$(cat "$installed")" == "$lock_hash" ]]; then
  log "unchanged lockfile, skipped"
else
  npm ci --ignore-scripts
  printf '%s\n' "$lock_hash" >"$installed"
fi
# NightProof's own Python parses target source, so the worktree needs its virtual environment too.
requirements_hash="$(shasum -a 256 requirements-dev.txt | cut -d' ' -f1)"
ready="$worktree/.venv/.nightproof-requirements-sha256"
if [[ ! -f "$ready" || "$(cat "$ready")" != "$requirements_hash" ]]; then
  python3.12 -m venv .venv
  .venv/bin/python -m pip install --quiet -r requirements-dev.txt
  .venv/bin/python -m pip check
  printf '%s\n' "$requirements_hash" >"$ready"
fi

log "4/8 using the data directory $DATA"
export NIGHTPROOF_DATA_DIR="$DATA"
mkdir -p "$DATA"

log "5/8 setting up the targets"
for target in "${TARGETS[@]}"; do
  npm run --silent target -- setup "$target" >/dev/null
  log "$target is ready"
done

log "6/8 copying the frozen SonarQube snapshot"
npm run --silent target -- sonar-copy "$campaign" "$REPOSITORY/.nightproof"

log "7/8 monitor in a second window, read-only: tail -n 20 -F $EVENTS"

log "8/8 starting $campaign under its supervisor"
exec "${supervise[@]}"

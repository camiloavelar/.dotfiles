#!/usr/bin/env bash
# Keep the superpowers ledger (.superpowers/sdd/<plan>/progress.md) up to date,
# so the herdr-app Tasks panel shows a task as done when it is done. Agents
# finish a task, commit, and move on without the "Task N: complete" line.
#
# A ledger is stale when its plan still has a task without a completion line
# and HEAD is newer than the ledger's last write. Only the session that runs
# the plan is told (its transcript names the plan file), and never a subagent:
# the controller keeps the ledger.
#
# Modes (see ~/.claude/settings.json):
#   commit  PostToolUse/Bash: after a git commit, remind once per ledger state
#   stop    Stop: block the stop once per commit, so the line is written (or
#           the agent says why it does not apply) before the turn ends
#
# Never fails the hook it runs in: anything unexpected exits 0 in silence.

set -uo pipefail

mode="${1:?usage: herdr-ledger-guard.sh commit|stop}"
payload="$(cat)"
state_dir="${XDG_RUNTIME_DIR:-$HOME/.cache}/claude-herdr-ledger"

command -v jq >/dev/null 2>&1 || exit 0
field() { jq -r "$1 // empty" <<<"$payload"; }

[[ -z $(field .agent_id) ]] || exit 0
if [[ $mode == commit ]]; then
  [[ $(field .tool_input.command) =~ (^|[^[:alnum:]_-])git[[:space:]].*commit ]] || exit 0
fi

session=$(field .session_id)
[[ $session =~ ^[A-Za-z0-9_-]+$ ]] || exit 0
transcript=$(field .transcript_path)
[[ -r $transcript ]] || exit 0
root=$(git -C "$(field .cwd)" rev-parse --show-toplevel 2>/dev/null) || exit 0
head=$(git -C "$root" rev-parse --short HEAD 2>/dev/null) || exit 0
head_at=$(git -C "$root" log -1 --format=%ct)

for ledger in "$root"/.superpowers/sdd/*/progress.md; do
  [[ -f $ledger ]] || continue
  ledger_at=$(date -r "$ledger" +%s) || continue
  ((head_at > ledger_at)) || continue

  plan=$(cat "${ledger%/*}/plan-path" 2>/dev/null)
  [[ -n $plan ]] || plan=$(sed -n '1s/^# SDD ledger — plan: //p' "$ledger")
  [[ -n $plan ]] || continue
  [[ $plan == /* ]] || plan="$root/$plan"
  [[ -f $plan ]] || continue
  grep -qF -e "${plan##*/}" "$transcript" || continue

  # the first task of the plan without a completion line
  next=$(comm -23 \
    <(grep -oE '^#{2,4} Task [0-9]+' "$plan" | grep -oE '[0-9]+$' | sort -u) \
    <(grep -oiE '^Task [0-9]+: complete' "$ledger" | grep -oE '[0-9]+' | sort -u) |
    sort -n | head -1)
  [[ -n $next ]] || continue

  # once per ledger state (commit) or per commit on that state (stop)
  key="$ledger $ledger_at"
  [[ $mode == stop ]] && key+=" $head"
  seen="$state_dir/$session.$mode"
  [[ $(cat "$seen" 2>/dev/null) != "$key" ]] || exit 0
  mkdir -p "$state_dir" && printf '%s\n' "$key" >"$seen"

  how="record it the way the skill you are running says: executing-plans runs its scripts/task-done, subagent-driven-development appends \"Task $next: complete (...)\" once the reviews pass"
  if [[ $mode == commit ]]; then
    jq -n --arg m "The plan ledger $ledger has no completion line for Task $next, and commit $head is newer than its last entry. If this commit finishes Task $next, $how. If the task is still in progress, carry on; this reminder does not repeat until the ledger changes." \
      '{hookSpecificOutput: {hookEventName: "PostToolUse", additionalContext: $m}}'
  else
    jq -n --arg m "Before you stop: the plan ledger $ledger has no completion line for Task $next, and commit $head is newer than its last entry. If Task $next is finished, $how. If it is not finished, or the commit is not part of this plan, say so in one line and stop; you will not be asked again for this commit." \
      '{decision: "block", reason: $m}'
  fi
  exit 0
done
exit 0

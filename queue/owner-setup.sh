#!/bin/sh
# For the repository owner. It changes repository settings, so it needs the admin role,
# and nothing in the pipeline runs it. See README.md, "Setting the queue up".
#
#   sh queue/owner-setup.sh show            the ruleset on main as it is now
#   sh queue/owner-setup.sh labels          create the queue's labels (safe to repeat)
#   sh queue/owner-setup.sh ruleset         save the ruleset as it is, then apply queue/ruleset.json
#   sh queue/owner-setup.sh restore FILE    put a saved ruleset back
set -eu
REPO=${REPO:-aygp-dr/stacked-petstore}
RULESET=${RULESET:-29904668}
here=$(cd "$(dirname "$0")" && pwd)
# The fields a ruleset update takes; bypass actors are kept only when the caller may see them.
putable='{name, target, enforcement, conditions, rules} + (if .bypass_actors then {bypass_actors} else {} end)'

need_admin() {
  [ "$(gh api "repos/$REPO" -q .permissions.admin)" = true ] || {
    echo "owner-setup: $(gh api user -q .login) is not an admin of $REPO; run this as the owner" >&2; exit 1; }
}

case "${1:-}" in
  show)
    gh api "repos/$REPO/rulesets/$RULESET" -q "$putable"
    ;;
  labels)
    label() { gh label create "$1" --repo "$REPO" --color "$2" --description "$3" --force; }
    label queue             0e8a16 "Intent: land this through the queue. The only way to main."
    label queue:first       5319e7 "A revert: first in line. Honoured only when the title starts with revert."
    label queue:landed      6f42c1 "The queue landed it: production served it, then main took it."
    label queue:conflict    d93f0b "Out of the queue: does not merge onto main or onto a change ahead of it."
    label queue:ejected     b60205 "Out of the queue: failed a check, staging, production or the risk rule. See the comment."
    label queue:needs-owner fbca04 "Out of the queue: changes the pipeline's own files; the owner lands it."
    ;;
  ruleset)
    need_admin
    saved=${TMPDIR:-/tmp}/ruleset-$RULESET-before-$(date +%Y%m%dT%H%M%S).json
    gh api "repos/$REPO/rulesets/$RULESET" -q "$putable" > "$saved"
    echo "owner-setup: the ruleset as it was is saved in $saved"
    gh api -X PUT "repos/$REPO/rulesets/$RULESET" --input "$here/ruleset.json" \
      -q '"owner-setup: ruleset \(.id) \"\(.name)\" now has rules: \([.rules[].type] | join(", ")); required: \([.rules[] | select(.type == "required_status_checks") | .parameters.required_status_checks[].context] | join(", "))"'
    echo "owner-setup: to undo: sh queue/owner-setup.sh restore $saved"
    ;;
  restore)
    need_admin
    [ -f "${2:-}" ] || { echo "usage: sh queue/owner-setup.sh restore FILE" >&2; exit 2; }
    gh api -X PUT "repos/$REPO/rulesets/$RULESET" --input "$2" -q '"owner-setup: ruleset \(.id) restored: \([.rules[].type] | join(", "))"'
    ;;
  *)
    sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac

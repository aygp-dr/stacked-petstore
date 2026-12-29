#!/bin/sh
# For the repository owner. It changes repository settings, so it needs the admin role,
# and nothing in the pipeline runs it. See README.md, "Setting the queue up".
#
#   sh queue/owner-setup.sh show            the ruleset on main as it is now
#   sh queue/owner-setup.sh labels          create the queue's labels (safe to repeat)
#   sh queue/owner-setup.sh ruleset         save the ruleset as it is, then apply queue/ruleset.json
#   sh queue/owner-setup.sh restore FILE    put a saved ruleset back
#   sh queue/owner-setup.sh lab-show        the ruleset on the lab lane's branch, if there is one
#   sh queue/owner-setup.sh lab-ruleset     create it from queue/ruleset-lab.json (or, if it exists, save it and apply that file)
set -eu
REPO=${REPO:-aygp-dr/stacked-petstore}
RULESET=${RULESET:-29904668}
here=$(cd "$(dirname "$0")" && pwd)
LAB_RULESET_NAME=$(sed -n 's/^  "name": "\(.*\)",$/\1/p' "$here/ruleset-lab.json")
lab_ruleset_id() { gh api "repos/$REPO/rulesets" -q ".[] | select(.name == \"$LAB_RULESET_NAME\") | .id"; }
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
    label queue:held        c5def5 "Set aside for a person: in a rollout, a business metric was worse and the error rate was not."
    label queue:rollout-again bfd4f2 "A person's word, used once: roll out again, as it is, a head that was set aside."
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
  lab-show)
    id=$(lab_ruleset_id)
    [ -n "$id" ] || { echo "owner-setup: no ruleset named \"$LAB_RULESET_NAME\" on $REPO"; exit 0; }
    gh api "repos/$REPO/rulesets/$id" -q "$putable"
    ;;
  lab-ruleset)
    # The lab lane's branch gets the same three rules as main, with the lab lane's own status. The
    # file names no bypass: whoever may bypass main's ruleset is copied from it, so the two agree.
    need_admin
    bypass=$(gh api "repos/$REPO/rulesets/$RULESET" -q '{bypass_actors: (.bypass_actors // [])}')
    body=${TMPDIR:-/tmp}/ruleset-lab-$(date +%Y%m%dT%H%M%S).json
    jq --argjson bypass "$bypass" '. + $bypass' "$here/ruleset-lab.json" > "$body"
    id=$(lab_ruleset_id)
    if [ -n "$id" ]; then
      saved=${TMPDIR:-/tmp}/ruleset-$id-before-$(date +%Y%m%dT%H%M%S).json
      gh api "repos/$REPO/rulesets/$id" -q "$putable" > "$saved"
      echo "owner-setup: the lab ruleset as it was is saved in $saved"
      gh api -X PUT "repos/$REPO/rulesets/$id" --input "$body" \
        -q '"owner-setup: ruleset \(.id) \"\(.name)\" now has rules: \([.rules[].type] | join(", ")); on: \(.conditions.ref_name.include | join(", "))"'
      echo "owner-setup: to undo: RULESET=$id sh queue/owner-setup.sh restore $saved"
    else
      gh api -X POST "repos/$REPO/rulesets" --input "$body" \
        -q '"owner-setup: created ruleset \(.id) \"\(.name)\": \([.rules[].type] | join(", ")); on: \(.conditions.ref_name.include | join(", "))"'
      echo "owner-setup: to undo: gh api -X DELETE repos/$REPO/rulesets/ID, with the id printed above"
    fi
    ;;
  *)
    sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac

#!/usr/bin/env bash
# Runs the app with its compose file against made-up providers, and restarts, updates and breaks it.
# Needs Docker with compose; removes everything it created.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
project=${E2E_PROJECT:-quota-e2e}
token=fake-api-token-6666
old_image=

compose() {
  docker compose --env-file /dev/null -p "$project" -f "$root/compose.yaml" -f "$root/test/compose.e2e.yaml" "$@"
}

finish() {
  local result=$?
  if [ "$result" -ne 0 ]; then compose logs --tail 50 || true; fi
  compose down --volumes --rmi local --timeout 5 >/dev/null 2>&1 || true
  if [ -n "$old_image" ]; then docker image rm "$old_image" >/dev/null 2>&1 || true; fi
  exit "$result"
}
trap finish EXIT

# ask <path> [wget options]: one request from the container whose network the app shares
ask() {
  compose exec -T fake wget -qO- --header "Authorization: Bearer $token" "${@:2}" "http://127.0.0.1:8080$1" 2>&1
}

# expect <what> <pattern> <path> [wget options]: asks until the answer matches
expect() {
  local answer=
  for _ in $(seq 20); do
    answer=$(ask "${@:3}" || true)
    if grep -qE -- "$2" <<<"$answer"; then
      echo "ok: $1"
      return
    fi
    sleep 1
  done
  printf 'FAILED: %s\nno match for: %s\nanswer:\n%s\n' "$1" "$2" "$answer"
  exit 1
}

# providers <JSON>: changes how the made-up providers answer
providers() {
  compose exec -T fake wget -qO- --post-data "$1" http://127.0.0.1:9000/_state >/dev/null
}

budgets() {
  echo "\"providerBudgets\": {\"azure\": {\"budget_limit\": 100, \"time_period\": \"30d\", \"spend\": $1, \"budget_reset_at\": null}}"
}

json=(--header 'Accept: application/json')
today=$(date -u +%F)

compose build --quiet
compose up -d --wait fake
providers "{$(budgets 10), \"keyInfo\": {\"spend\": 5, \"max_budget\": 90}, \"costs\": [
  {\"provider\": \"openai\", \"day\": \"$today\", \"amount\": 22},
  {\"provider\": \"anthropic\", \"day\": \"$today\", \"amount\": 33},
  {\"provider\": \"azure\", \"day\": \"$today\", \"amount\": 44}]}"
compose up -d --wait quota

expect 'OpenAI spend, key from a file' 'openai +ok +78\.00 USD' /
expect 'Azure spend' 'azure +ok +56\.00 USD' /
expect 'Anthropic spend' 'anthropic +ok +(67|100)\.00 USD' /
expect 'manual value' 'by-hand +ok +60% ' /
expect 'JSON' '^\{"generated_at":"[0-9T:-]+Z","providers":\[\{"rank":1,' / "${json[@]}"
expect 'filter by model' '^1\. +azure .*' '/?model=model-c'
expect 'filter by family' '\(model-b\)$' '/?family=first'
expect 'unknown model' '404' '/?model=model'
token=wrong expect 'wrong token' '401' /
expect 'health check' '^ok$' /healthz

providers "{$(budgets 97)}"
compose restart quota
expect 'exhausted gateway budget' '"id":"azure".*"status":"exhausted","limited_by":"gateway"' /providers/azure "${json[@]}"

providers '{"mode": "down"}'
compose restart quota
expect 'restart while every provider is down' '"value":78,.*"stale":false,"error":"cannot connect' /providers/openai "${json[@]}"

old_image=$(docker inspect --format '{{.Image}}' "$(compose ps -q quota)")
# --no-deps: rebuilding the fake too can recreate it, and it would forget that the providers are down.
E2E_VERSION=2 compose up -d --build --quiet-build --wait --no-deps quota
new_image=$(docker inspect --format '{{.Image}}' "$(compose ps -q quota)")
[ "$old_image" != "$new_image" ] || { echo 'FAILED: the image did not change'; exit 1; }
expect 'new image while every provider is down' '"value":78,.*"stale":false,"error":"cannot connect' /providers/openai "${json[@]}"

providers '{"mode": "denied"}'
export E2E_VERSION=2
compose restart quota
expect 'missing permission' '"error":"permission missing' /providers/openai "${json[@]}"
expect 'missing permission for Azure' '"error":"[^"]*(permission missing|rejected)' /providers/azure "${json[@]}"

output=$(compose logs --no-log-prefix quota; ask /; ask / "${json[@]}")
if grep -E 'fake-[a-z-]+-[0-9]{4}' <<<"$output"; then
  echo 'FAILED: a secret is in the output'
  exit 1
fi
echo 'ok: no secret in output or logs'

if compose logs --no-log-prefix quota | grep -vE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z (info|error) '; then
  echo 'FAILED: a log line without a UTC time'
  exit 1
fi
echo 'ok: every log line has a UTC time'

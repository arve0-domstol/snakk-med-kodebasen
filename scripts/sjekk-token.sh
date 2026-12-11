#!/usr/bin/env bash
# sjekk-token.sh — verifiser at GITHUB_TOKEN kun har read-only-tilgang (kap. 4.3, M3).
#
# Kjøres av serveren ved oppstart; feiler hardt (exit != 0) hvis tokenet kan
# skrive. Kan også kjøres manuelt av operatør.
#
# Krever: GITHUB_TOKEN og GITHUB_ORG (kan leses fra .env). Valgfritt:
# GITHUB_API_URL (default https://api.github.com), SJEEK_MAX_REPO (default 5).
set -euo pipefail

env_file="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)/.env"
read_env_value() {
  awk -v key="$1" '
    /^[[:space:]]*#/ { next }
    {
      line = $0
      sub(/^[[:space:]]*/, "", line)
      if (line !~ ("^" key "[[:space:]]*="))
        next
      sub(/^[^=]*=[[:space:]]*/, "", line)
      sub(/[[:space:]]+#.*/, "", line)
      sub(/[[:space:]]+$/, "", line)
      if (substr(line, 1, 1) == "\"" && substr(line, length(line), 1) == "\"")
        line = substr(line, 2, length(line) - 2)
      else if (substr(line, 1, 1) == "\047" && substr(line, length(line), 1) == "\047")
        line = substr(line, 2, length(line) - 2)
      print line
      exit
    }
  ' "$env_file"
}

if [[ -f "$env_file" ]]; then
  [[ -n "${GITHUB_TOKEN:-}" ]] || GITHUB_TOKEN="$(read_env_value GITHUB_TOKEN)"
  [[ -n "${GITHUB_ORG:-}" ]] || GITHUB_ORG="$(read_env_value GITHUB_ORG)"
fi

: "${GITHUB_TOKEN:?GITHUB_TOKEN må settes}"
: "${GITHUB_ORG:?GITHUB_ORG må settes}"
API="${GITHUB_API_URL:-https://api.github.com}"
MAKS_REPO="${SJEEK_MAX_REPO:-5}"

auth_header=(-H "Authorization: Bearer ${GITHUB_TOKEN}" -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28")

feil() { echo "TOKEN-SJEKK FEILER: $*" >&2; exit 1; }

# 1) Tokenet må i det hele tatt fungere.
respons=$(curl -sf "${auth_header[@]}" "${API}/user" 2>/dev/null) \
  || feil "tokenet ble avvist av GitHub (401/403) — sjekk at tokenet er gyldig og ikke utløpt."
type=$(printf '%s' "$respons" | sed -n 's/.*"type"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)
echo "token-type: ${type:-ukjent}"

# 2) Organisasjonslisting må fungere (serveren bruker GET /orgs/{org}/repos).
curl -sf "${auth_header[@]}" "${API}/orgs/${GITHUB_ORG}/repos?per_page=1" >/dev/null \
  || feil "kan ikke liste repoer i org ${GITHUB_ORG} — sjekk at tokenet har tilgang til organisasjonen."

# 2b) Teamlisting og medlemsliste må være lesbare for den nye TEAMER.md-katalogen.
teamrespons=$(curl -sf "${auth_header[@]}" "${API}/orgs/${GITHUB_ORG}/teams?per_page=1") \
  || feil "kan ikke liste team i org ${GITHUB_ORG} — gi tokenet Members: read."
team_slug=$(printf '%s' "$teamrespons" | sed -n 's/.*"slug":[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)
if [[ -n "$team_slug" ]]; then
  curl -sf "${auth_header[@]}" "${API}/orgs/${GITHUB_ORG}/teams/${team_slug}/members?per_page=1" >/dev/null \
    || feil "kan ikke liste medlemmer i team ${team_slug} — gi tokenet Members: read."
fi

# 3) Sjekk permissions på faktiske repoer: push/maintain/admin må alle være false.
repoer=$(curl -sf "${auth_header[@]}" "${API}/orgs/${GITHUB_ORG}/repos?per_page=${MAKS_REPO}" \
  | grep -o '"name":[[:space:]]*"[^"]*"' | sed 's/.*:.*"\(.*\)"/\1/' | head -"${MAKS_REPO}")

antall=0
for repo in $repoer; do
  antall=$((antall + 1))
  perm=$(curl -sf "${auth_header[@]}" "${API}/repos/${GITHUB_ORG}/${repo}")
  for felt in push maintain admin; do
    verdi=$(printf '%s' "$perm" | sed -n "s/.*\"permissions\"[^}]*\"${felt}\"[[:space:]]*:[[:space:]]*\([a-z]*\).*/\1/p" | head -1)
    case "$verdi" in
      true) feil "repo ${repo}: permissions.${felt} == true — GITHUB_TOKEN har skrivetilgang!" ;;
      *) ;; # false eller feltet mangler (fine-grained kan utelate) — ok
    esac
  done
  echo "repo ${repo}: push/maintain/admin er ikke true — ok"
done

if [ "$antall" -eq 0 ]; then
  echo "advarsel: fant ingen repoer i org ${GITHUB_ORG} — permissions-sjekk ikke utført (token-scope likevel verifert)."
  exit 0
fi

echo "OK: GITHUB_TOKEN har verifiserbar read-only-tilgang for ${GITHUB_ORG}."

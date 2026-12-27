#!/usr/bin/env bash
# Überträgt den gespeicherten Stand von der Vercel- auf die Railway-Fassung.
#
#   SST_KEY='passwort' ./migrate-state.sh              beide Seiten gleich
#   SRC_KEY='vercel' DST_KEY='railway' ./migrate-state.sh  unterschiedliche
#
# Die Passwörter werden nur aus der Umgebung gelesen und nirgends protokolliert.
# Ohne --force bricht das Skript ab, wenn auf Railway schon Daten liegen.

set -euo pipefail

FROM="${FROM:-https://stammtischtrainer-ranking.vercel.app}"
TO="${TO:-https://ranking-production-9e76d531.up.railway.app}"
FORCE="${1:-}"

SRC_KEY="${SRC_KEY:-${SST_KEY:-}}"
DST_KEY="${DST_KEY:-${SST_KEY:-}}"
# Beim Kopieren aus einem Dashboard rutschen leicht Leerzeichen oder ein
# Zeilenumbruch mit — die würden als Teil des Passworts gesendet.
trim() { printf '%s' "$1" | tr -d '\r\n' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'; }
for v in SRC_KEY DST_KEY; do
  before="$(eval printf '%s' "\"\$$v\"")"
  after="$(trim "$before")"
  if [ "$before" != "$after" ]; then
    echo "Hinweis: Leerzeichen am Rand von $v entfernt (${#before} -> ${#after} Zeichen)." >&2
  fi
  eval "$v=\$after"
done

if [ -z "$SRC_KEY" ] || [ -z "$DST_KEY" ]; then
  echo "Kein Passwort gesetzt." >&2
  echo "  gleiches auf beiden Seiten:  SST_KEY='...' ./migrate-state.sh" >&2
  echo "  unterschiedliche:            SRC_KEY='vercel' DST_KEY='railway' ./migrate-state.sh" >&2
  exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

api() {  # api <methode> <basis> <schluessel> [datei]
  local m="$1" base="$2" key="$3" file="${4:-}"
  if [ -n "$file" ]; then
    curl -sS -m 60 -X "$m" -H "x-sst-key: $key" -H 'content-type: application/json' \
      --data-binary "@$file" -w '\n%{http_code}' "$base/api/state"
  else
    curl -sS -m 60 -X "$m" -H "x-sst-key: $key" -w '\n%{http_code}' "$base/api/state"
  fi
}

split() { body="$(sed '$d' "$1")"; code="$(tail -n1 "$1")"; }

echo "Lese Stand von $FROM … (Passwort: ${#SRC_KEY} Zeichen)"
api GET "$FROM" "$SRC_KEY" > "$tmp/src.raw"; split "$tmp/src.raw"
if [ "$code" != "200" ]; then
  echo "Lesen von Vercel fehlgeschlagen (HTTP $code): $body" >&2
  [ "$code" = "401" ] && echo "-> Das Passwort passt nicht zu VERCEL. Wert dort: Settings - Environment Variables - SST_KEY." >&2
  exit 1
fi
printf '%s' "$body" > "$tmp/src.json"

python3 - "$tmp/src.json" "$tmp/state.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1]))
st=d.get("state")
if st is None:
    print("Auf der Quelle liegt kein Stand — nichts zu übertragen."); sys.exit(2)
pool=len((st.get("pool") or {}).get("players") or [])
eds=len(st.get("editions") or [])
entries=sum(len(v or {}) for v in (st.get("rankings") or {}).values())
print(f"Gefunden: {pool} Spieler, {eds} Rankings, {entries} Positions-Eintraege")
json.dump(st,open(sys.argv[2],"w"))
PY

echo "Prüfe Ziel $TO …"
api GET "$TO" "$DST_KEY" > "$tmp/dst.raw"; split "$tmp/dst.raw"
if [ "$code" != "200" ]; then
  echo "Ziel antwortet HTTP $code: $body" >&2
  [ "$code" = "401" ] && echo "-> Das Passwort passt nicht zu RAILWAY." >&2
  exit 1
fi
printf '%s' "$body" > "$tmp/dst.json"

version="$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d.get("version",0))' "$tmp/dst.json")"
belegt="$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print("ja" if d.get("state") else "nein")' "$tmp/dst.json")"

if [ "$belegt" = "ja" ] && [ "$FORCE" != "--force" ]; then
  echo "Auf dem Ziel liegt bereits ein Stand (Version $version)." >&2
  echo "Zum Überschreiben: SST_KEY='...' ./migrate-state.sh --force" >&2
  exit 1
fi

python3 -c 'import json,sys;json.dump({"baseVersion":int(sys.argv[2]),"state":json.load(open(sys.argv[1]))},open(sys.argv[3],"w"))' \
  "$tmp/state.json" "$version" "$tmp/put.json"

echo "Schreibe auf $TO …"
api PUT "$TO" "$DST_KEY" "$tmp/put.json" > "$tmp/put.raw"; split "$tmp/put.raw"
[ "$code" = "200" ] || { echo "Schreiben fehlgeschlagen (HTTP $code): $body" >&2; exit 1; }

echo "Fertig. $body"
echo "Zur Kontrolle: $TO im Browser öffnen."

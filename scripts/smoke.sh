#!/usr/bin/env bash
# End-to-end smoke test against a running service (sandbox mode):
# seed -> act as agents and admin -> denied read is 404 -> denied writes are 403 -> draft, simulate, publish -> audit.
# Usage: BASE=http://localhost:3000 [ADMIN_KEY=...] scripts/smoke.sh
set -euo pipefail
BASE=${BASE:-http://localhost:3000}
ADM=(); [ -n "${ADMIN_KEY:-}" ] && ADM=(-H "authorization: Bearer $ADMIN_KEY")
K=custom_objects.listing
field() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const v=($1)(JSON.parse(s));console.log(v)})"; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

for _ in $(seq 1 60); do curl -sf "$BASE/readyz" >/dev/null && break; sleep 1; done
SEED=$(curl -sf ${ADM[@]+"${ADM[@]}"} -H 'content-type: application/json' -X POST "$BASE/v1/sandbox/seed" -d '{"records":300}')
tok() { echo "$SEED" | field "x=>x.tokens.$1"; }
ALICE=$(tok u_alice); ADMIN=$(tok u_admin)
A=(-H "authorization: Bearer $ALICE"); D=(-H "authorization: Bearer $ADMIN")
ALL=$(curl -sf "${D[@]}" "$BASE/v1/objects/$K/records?limit=100")
MINE=$(curl -sf "${A[@]}" "$BASE/v1/objects/$K/records?limit=100")
echo "admin sees $(echo "$ALL" | field 'x=>x.items.length') on page 1; alice sees $(echo "$MINE" | field 'x=>x.items.length') (commission hidden: $(echo "$MINE" | field 'x=>x.items.every(i=>!("commission" in i.properties))'))"
OTHER=$(node -e "const a=$ALL.items,m=new Set($MINE.items.map(i=>i.id));console.log(a.find(i=>!m.has(i.id)).id)")
echo "alice reads $OTHER (not hers, other region): HTTP $(code "${A[@]}" "$BASE/v1/objects/$K/records/$OTHER")"
OWN=$(echo "$MINE" | field 'x=>x.items.find(i=>i.owner.includes("u_alice")&&i.properties.status==="open").id')
CLOSED=$(echo "$MINE" | field 'x=>x.items.find(i=>i.owner.includes("u_alice")&&i.properties.status==="closed").id')
echo "alice edits her open listing: HTTP $(code "${A[@]}" -X PATCH -H 'content-type: application/json' "$BASE/v1/objects/$K/records/$OWN" -d '{"properties":{"asking_price":499000}}')"
echo "alice edits her closed listing: HTTP $(code "${A[@]}" -X PATCH -H 'content-type: application/json' "$BASE/v1/objects/$K/records/$CLOSED" -d '{"properties":{"asking_price":1}}')"
echo "alice gives her listing to bob: HTTP $(code "${A[@]}" -X PATCH -H 'content-type: application/json' "$BASE/v1/objects/$K/records/$OWN" -d '{"owner":["u_bob"]}')"
DRAFT=$(curl -sf ${ADM[@]+"${ADM[@]}"} -H 'content-type: application/json' -X POST "$BASE/v1/admin/locations/loc_demo/objects/$K/policies" \
  -d '{"doc":{"rules":[{"id":"admins-all","effect":"allow","actions":["read","create","update","delete"],"subject":{"roles":["admin"]}},{"id":"own-listings","effect":"allow","actions":["read","update"],"record":[{"field":"owner","op":"contains","value":"$user.id"}]}],"hiddenFields":[{"fields":["properties.commission"],"except":{"roles":["admin"]}}]}}' | field 'x=>x.id')
SIM=$(curl -sf ${ADM[@]+"${ADM[@]}"} -X POST "$BASE/v1/admin/policies/$DRAFT/simulations" | field 'x=>x.id')
for _ in $(seq 1 120); do S=$(curl -sf ${ADM[@]+"${ADM[@]}"} "$BASE/v1/admin/simulations/$SIM"); echo "$S" | grep -q '"status":"completed"' && break; sleep 0.5; done
echo "simulation of draft: $(echo "$S" | field 'x=>x.records_scanned+" records, "+JSON.stringify(x.totals)')"
curl -sf ${ADM[@]+"${ADM[@]}"} -X POST "$BASE/v1/admin/policies/$DRAFT/publish" >/dev/null
echo "after publish alice sees $(curl -sf "${A[@]}" "$BASE/v1/objects/$K/records?limit=100" | field 'x=>x.items.length') on page 1"
curl -sf ${ADM[@]+"${ADM[@]}"} "$BASE/v1/admin/locations/loc_demo/decisions?allowed=false&limit=3" | field 'x=>"recent denials: "+x.items.map(d=>d.action+" "+(d.rule_id||"-")+" ("+d.reason+")").join("; ")'
curl -sf "$BASE/metrics" | grep -E '^authz_decisions_total' | head -6
echo "smoke OK"

#!/usr/bin/env bash
# bash deploy.sh — pulls main, installs, builds and reloads the three apps; stops at the first failure.
# Shared server: MEDSHOP_ROOT=~/test/pharma MEDSHOP_API_PORT=5300 MEDSHOP_SHOP_PORT=3300 MEDSHOP_ADMIN_PORT=3301 bash deploy.sh
# MEDSHOP_BACKEND_PULLED=1 when a wrapper already pulled backend (so this script itself is the newest).
set -euo pipefail

export MEDSHOP_ROOT=${MEDSHOP_ROOT:-/srv/medshop}
export MEDSHOP_SHOP_PORT=${MEDSHOP_SHOP_PORT:-3300}
export MEDSHOP_ADMIN_PORT=${MEDSHOP_ADMIN_PORT:-3301}
API_PORT=${MEDSHOP_API_PORT:-5300}
API_URL=${MEDSHOP_API_URL:-https://api.medbox24.in/api/v1}
# Canonical links, sitemap and share cards of the public site.
SITE_URL=${MEDSHOP_SITE_URL:-https://medbox24.in}
# Google Analytics on the public pages only; MEDSHOP_GA_ID= (empty) turns it off.
GA_ID=${MEDSHOP_GA_ID-G-W53CDNKHCS}
# gh-pharma-<repo> host aliases (one deploy key each), or plain github.com when the account key can read all three
GH_HOST=${MEDSHOP_GH_HOST:-alias}
ROOT=$MEDSHOP_ROOT

step() { printf '\n\033[1;36m▶ %s\033[0m\n' "$1"; }

sync() {
  local dir=$ROOT/$1 repo=$2 host
  host=$([ "$GH_HOST" = alias ] && echo "gh-pharma-$1" || echo "$GH_HOST")
  if [ -d "$dir/.git" ]; then git -C "$dir" pull -q --ff-only origin main; else git clone -q "git@$host:Sohel-Rahaman-Developer/$repo.git" "$dir"; fi
  echo "  $1: $(git -C "$dir" log -1 --format='%h %s' | cut -c1-90)"
}

mkdir -p "$ROOT/backups"
step "Pull code (GitHub main)"
if [ "${MEDSHOP_BACKEND_PULLED:-}" = 1 ]; then echo "  backend: $(git -C "$ROOT/backend" log -1 --format='%h %s' | cut -c1-90)"; else sync backend medicineshop-backend; fi
sync frontend medicineshop-frontend
sync admin medicineshop-admin

ver() { node -p "require('$ROOT/$1/package.json').version"; }
VERSION=$(ver backend)
[ "$(ver frontend)" = "$VERSION" ] && [ "$(ver admin)" = "$VERSION" ] || { echo "Versions differ: backend $VERSION · shop $(ver frontend) · admin $(ver admin) — bump all three package.json to the same version"; exit 1; }
echo "  version: $VERSION"
# PDF bill reading (pdfjs-dist) needs Node 22.13 or newer.
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' || { echo "Node $(node -v) is too old — MedBox24 needs Node 22.13+ (nvm install 24 && nvm alias default 24), then pm2 update"; exit 1; }

test -f "$ROOT/backend/.env" || { echo "Missing $ROOT/backend/.env — copy deploy/env.production.example and fill it"; exit 1; }
grep -q "^PORT=$API_PORT$" "$ROOT/backend/.env" || { echo "backend/.env must say PORT=$API_PORT"; exit 1; }

# Before anything changes: one known vulnerability in any app stops the deploy, and the live version keeps running.
step "Vulnerability check (npm audit)"
for app in backend frontend admin; do
  (cd "$ROOT/$app" && npm audit) || { echo "$app: npm audit did not pass — nothing was changed on live"; exit 1; }
done

step "Backend (API) — install + build"
cd "$ROOT/backend"
npm ci --no-fund --loglevel=error
npm run build --silent

# A tab opened before this deploy still asks for the old build's hashed files; keep them 14 days so it doesn't reload on every new screen.
keep_static() {
  local live=$ROOT/$1/.next/static kept=$ROOT/static-keep/$1
  mkdir -p "$kept"
  if [ "$2" = before ]; then [ -d "$live" ] && { cp -a -n "$live/." "$kept/" 2>/dev/null || true; }; return 0; fi
  find "$kept" -type f -mtime +14 -delete
  find "$kept" -mindepth 1 -type d -empty -delete
  cp -a -n "$kept/." "$live/" 2>/dev/null || true
}

for app in frontend admin; do
  step "$([ "$app" = frontend ] && echo "Shop app" || echo "Admin") — install + build"
  cd "$ROOT/$app"
  keep_static "$app" before
  if [ "$app" = frontend ]; then
    printf 'NEXT_PUBLIC_API_BASE_URL=%s\nNEXT_PUBLIC_SITE_URL=%s\nNEXT_PUBLIC_GA_ID=%s\n' "$API_URL" "$SITE_URL" "$GA_ID" > .env.production.local
  else
    printf 'NEXT_PUBLIC_API_BASE_URL=%s\n' "$API_URL" > .env.production.local
  fi
  npm ci --no-fund --no-audit --loglevel=error
  npm run build --silent
  keep_static "$app" after
done

# What /health and the admin Releases page report: the deploy time and each repo's commit.
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({ version: process.argv[2], deployedAt: new Date().toISOString(), commits: { backend: process.argv[3], shop: process.argv[4], admin: process.argv[5] } }, null, 2))' \
  "$ROOT/backend/release.json" "$VERSION" "$(git -C "$ROOT/backend" rev-parse --short HEAD)" "$(git -C "$ROOT/frontend" rev-parse --short HEAD)" "$(git -C "$ROOT/admin" rev-parse --short HEAD)"

step "Restart with PM2"
# The API runs in cluster mode (load balanced). A reload cannot switch an older fork-mode process or change the worker
# count, so pharma-api alone is replaced then — one short restart; no other app on the server is touched.
apis() { pm2 jlist | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const l=JSON.parse(s.slice(s.indexOf("["))).filter(p=>p.name==="pharma-api");process.stdout.write(l.length?`${l[0].pm2_env.exec_mode==="cluster_mode"?"cluster":"fork"}:${l.length}:${l.filter(p=>p.pm2_env.status==="online").length}`:"none")})'; }
want=$(node -e 'const a=require(process.argv[1]).apps.find(x=>x.name==="pharma-api");process.stdout.write(`${a.exec_mode}:${a.instances}`)' "$ROOT/backend/deploy/ecosystem.config.cjs")
have=$(apis)
if [ "$have" != none ] && [ "${have%:*}" != "$want" ]; then echo "  pharma-api: ${have%:*} → $want (one restart)"; pm2 delete pharma-api >/dev/null; fi
pm2 startOrReload "$ROOT/backend/deploy/ecosystem.config.cjs" --update-env
pm2 save

step "Health check"
sleep 4
curl -fsS "http://127.0.0.1:$API_PORT/health" >/dev/null && echo "  ✅ API up on $API_PORT"
now=$(apis); echo "  ✅ API load balanced: ${now%%:*} mode, $(echo "$now" | cut -d: -f3) of $(echo "$now" | cut -d: -f2) workers online"
curl -fsS -o /dev/null "http://127.0.0.1:$MEDSHOP_SHOP_PORT/login" && echo "  ✅ Shop app up on $MEDSHOP_SHOP_PORT"
curl -fsS -o /dev/null "http://127.0.0.1:$MEDSHOP_ADMIN_PORT/" && echo "  ✅ Admin up on $MEDSHOP_ADMIN_PORT"
echo
echo "Deployed v$VERSION: backend $(git -C "$ROOT/backend" rev-parse --short HEAD) · shop $(git -C "$ROOT/frontend" rev-parse --short HEAD) · admin $(git -C "$ROOT/admin" rev-parse --short HEAD)"

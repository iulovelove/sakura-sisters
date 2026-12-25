#!/bin/sh
# 凌霜自部署白名单脚本（老公授权）：只做固定动作，不接受任意命令。
# 用法：deploy-from-dev.sh <dev-workspace>
# 环境：SISTERS_PROD_DIR（生产目录，默认 /root/sisters-web）
#       SISTERS_SITE_URL（验收地址，默认 https://sisters.sssuper.xyz）
# 流程：备份 data → 同步代码（排除 data/.env/凭据）→ docker compose
#       重建 → 验站点 200 → 失败自动回滚备份并退出非零。
set -eu
WS="${1:?usage: deploy-from-dev.sh <dev-workspace>}"
PROD="${SISTERS_PROD_DIR:-/root/sisters-web}"
SITE="${SISTERS_SITE_URL:-https://sisters.sssuper.xyz}"
[ -d "$WS/.git" ] || { echo "dev workspace not a git repo: $WS"; exit 2; }
[ -d "$PROD" ] || { echo "prod dir missing: $PROD"; exit 2; }
TS="$(date +%Y%m%d-%H%M%S)"
BAK="$PROD/data.bak-$TS"
CODEBAK="$PROD/.code-bak-$TS"
echo "[deploy] backup data -> $BAK"
cp -a "$PROD/data" "$BAK"
mkdir -p "$CODEBAK"
for d in public lib scripts; do [ -d "$PROD/$d" ] && cp -a "$PROD/$d" "$CODEBAK/$d" || true; done
for f in server.js package.json Dockerfile docker-compose.yml; do
  [ -f "$PROD/$f" ] && cp -a "$PROD/$f" "$CODEBAK/$f" || true
done
rollback() {
  echo "[deploy] FAILED, rolling back"
  for d in public lib scripts; do
    [ -d "$CODEBAK/$d" ] && { rm -rf "$PROD/$d"; cp -a "$CODEBAK/$d" "$PROD/$d"; } || true
  done
  for f in server.js package.json Dockerfile docker-compose.yml; do
    [ -f "$CODEBAK/$f" ] && cp -a "$CODEBAK/$f" "$PROD/$f" || true
  done
  rm -rf "$PROD/data"; cp -a "$BAK" "$PROD/data"
  (cd "$PROD" && docker compose up -d --build) || true
  echo "[deploy] rolled back to backup $BAK"
}
trap 'rollback; exit 1' INT TERM
echo "[deploy] sync code $WS -> $PROD (excluding data/.env/credentials)"
for d in public lib scripts; do
  rm -rf "$PROD/$d"; cp -a "$WS/$d" "$PROD/$d"
done
for f in server.js package.json Dockerfile; do cp -a "$WS/$f" "$PROD/$f"; done
# never touch prod docker-compose.yml/.env/data (server config + secrets)
chmod -R a+rX "$PROD/public" "$PROD/lib" "$PROD/scripts" || true
echo "[deploy] docker compose rebuild"
if ! (cd "$PROD" && docker compose up -d --build); then rollback; exit 1; fi
echo "[deploy] verify $SITE"
ok=0
i=0
while [ $i -lt 15 ]; do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$SITE" || echo 000)"
  echo "[deploy] site http $code"
  [ "$code" = "200" ] && { ok=1; break; }
  i=$((i+1)); sleep 4
done
if [ "$ok" != "1" ]; then rollback; exit 1; fi
rm -rf "$CODEBAK"
echo "[deploy] OK site 200, data backup kept at $BAK"

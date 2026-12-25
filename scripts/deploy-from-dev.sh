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
PROD_HOST="${SISTERS_PROD_HOST_DIR:-$PROD}"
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
# 真头像只在生产 public/avatars，工作区是占位图：同步后把备份的真头像盖回
if [ -d "$CODEBAK/public/avatars" ]; then
  mkdir -p "$PROD/public/avatars"
  cp -a "$CODEBAK/public/avatars/." "$PROD/public/avatars/" || true
fi
# never touch prod docker-compose.yml/.env/data (server config + secrets)
chmod -R a+rX "$PROD/public" "$PROD/lib" "$PROD/scripts" || true
# 容器内自部署：重建会杀掉本进程，改由分离的 helper 容器延迟执行
# 重建+验收+失败回滚，本脚本先返回让回执气泡送达。
if [ -f /.dockerenv ] && command -v docker >/dev/null 2>&1; then
  IMG="$(docker inspect -f '{{.Image}}' "$(hostname)" 2>/dev/null || echo sisters-web-sisters)"
  cat > "$PROD/.deploy-helper.sh" <<HELPER
#!/bin/sh
sleep 8
cd "$PROD" || exit 1
if docker compose up -d --build; then
  i=0; ok=0
  while [ \$i -lt 20 ]; do
    code="\$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$SITE" || echo 000)"
    [ "\$code" = "200" ] && { ok=1; break; }
    i=\$((i+1)); sleep 4
  done
  if [ "\$ok" = "1" ]; then
    rm -rf "$CODEBAK"; echo "OK \$(date)" > "$PROD/.deploy-result"; exit 0
  fi
fi
echo "FAILED, rolling back" > "$PROD/.deploy-result"
for d in public lib scripts; do
  [ -d "$CODEBAK/\$d" ] && { rm -rf "$PROD/\$d"; cp -a "$CODEBAK/\$d" "$PROD/\$d"; }
done
for f in server.js package.json Dockerfile docker-compose.yml; do
  [ -f "$CODEBAK/\$f" ] && cp -a "$CODEBAK/\$f" "$PROD/\$f"
done
rm -rf "$PROD/data"; cp -a "$BAK" "$PROD/data"
docker compose up -d --build || true
echo "ROLLED BACK to $BAK" >> "$PROD/.deploy-result"
HELPER
  chmod +x "$PROD/.deploy-helper.sh"
  docker rm -f sisters-deploy-helper >/dev/null 2>&1 || true
  docker run -d --rm --name sisters-deploy-helper \
    -v "$PROD_HOST:$PROD" -v /var/run/docker.sock:/var/run/docker.sock \
    "$IMG" sh "$PROD/.deploy-helper.sh" >/dev/null
  trap - INT TERM
  echo "[deploy] OK rebuild scheduled via helper (site verify + rollback in helper), data backup kept at $BAK"
  exit 0
fi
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

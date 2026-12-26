#!/bin/sh
# 由白名单脚本在生产项目根目录启动。不要把 helper 启动当作验收成功。
set -eu
PROJECT=$1 OLD=$2 APP=$3 SITE=$4 TS=$5
BACKUP=".code-bak-$TS"
# helper 被自动删除，保留构建输出，且不把配置、历史备份或数据发给 builder。
umask 077
LOG=".deploy-$TS.log"
exec 3>&1 >> "$LOG" 2>&1
stage=preflight
switched=no
previous="sisters-local:previous-$TS"
candidate="sisters-local:candidate-$TS"
activate() {
  printf 'services:\n  sisters:\n    image: %s\n' "$1" |
    docker compose --project-directory "$PWD" -p "$PROJECT" -f docker-compose.yml -f - \
      up -d --no-build --pull never --force-recreate sisters
}
rollback() {
  rc=$?
  trap - EXIT INT TERM
  set +e
  echo "FAILED $stage exit=$rc log=$LOG, rolling back" > .deploy-result
  echo "FAILED $stage exit=$rc"
  failed=no
  for f in public lib scripts server.js package.json Dockerfile; do
    if [ -e "$BACKUP/$f" ]; then
      rm -rf "$f" && cp -a "$BACKUP/$f" . || failed=yes
    else
      failed=yes
    fi
  done
  if [ "$switched" = yes ]; then
    activate "$previous" || failed=yes
  fi
  [ "$(docker inspect -f '{{.State.Running}}' sisters-web)" = true ] || failed=yes
  if [ "$switched" = yes ]; then
    [ "$(docker inspect -f '{{.Image}}' sisters-web)" = "$OLD_IMAGE" ] || failed=yes
  else
    [ "$(docker inspect -f '{{.Id}}' sisters-web)" = "$OLD" ] || failed=yes
  fi
  if [ "$failed" = no ]; then echo "ROLLED BACK $TS"; else echo "ROLLBACK FAILED $TS"; fi >> .deploy-result
  cat .deploy-result >&3
  exit 1
}
trap rollback EXIT
trap 'exit 1' INT TERM
echo "project=$PROJECT cwd=$PWD uid=$(id -u) old=$OLD"
[ -d "$BACKUP" ] && [ -f docker-compose.yml ]
sleep "$6"
OLD_IMAGE="$(docker inspect -f '{{.Image}}' "$OLD")"
docker tag "$OLD_IMAGE" "$previous"
stage=build
echo "Building $candidate from code archive"
tar -cf "$BACKUP/context.tar" Dockerfile package.json server.js public lib scripts
BUILDKIT_PROGRESS=plain docker build -t "$candidate" - < "$BACKUP/context.tar"
rm "$BACKUP/context.tar"
stage=activate
switched=yes
activate "$candidate"
stage=container
NEW="$(docker inspect -f '{{.Id}}' sisters-web)"
[ "$NEW" != "$OLD" ]
[ "$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' "$NEW")" = "$PWD/data" ]
echo "$APP  public/app.js" | sha256sum -c -
docker exec "$NEW" sha256sum /app/public/app.js | grep -q "^$APP "
stage=providers
# 凌霜/溟月登录态验收：挂载、env、auth 文件、codex login status
# 任一不对就回滚，不把掉线版本留在生产。只查存在性，不打印密钥。
docker inspect -f '{{range .Mounts}}{{.Destination}} {{end}}' "$NEW" |
  grep -q '/home/node/.codex' || { echo "codex-home 挂载丢失"; exit 1; }
docker exec "$NEW" sh -c 'test -r "$CODEX_HOME/auth.json"' ||
  { echo "凌霜 auth.json 不可读"; exit 1; }
docker exec "$NEW" codex login status 2>&1 | grep -qi 'logged in' ||
  { echo "凌霜 Codex 未登录"; exit 1; }
docker exec "$NEW" sh -c 'test -n "$DEEPSEEK_API_KEY"' ||
  { echo "溟月 DEEPSEEK_API_KEY 未注入"; exit 1; }
echo "providers ok: lingshuang logged in, mingyue key present"
stage=site
i=0
while [ "$i" -lt 20 ]; do
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$SITE" || true)"
  # Served app.js has __BUILD__ stamped with the 12-hex build id;
  # unstamp it before comparing with the raw file hash.
  curl -fsS --max-time 10 "${SITE%/}/app.js?v=$APP" > "$BACKUP/served-app.js" || true
  build_id="$(sed -n "s/.*APP_BUILD = '\([0-9a-f]\{12\}\)'.*/\1/p" "$BACKUP/served-app.js" | head -1)"
  if [ "$code" = 200 ] && [ -n "$build_id" ] &&
     sed "s/$build_id/__BUILD__/g" "$BACKUP/served-app.js" | sha256sum | grep -q "^$APP "; then
    echo "OK $TS $NEW HTTP 200 $APP" > .deploy-result
    trap - EXIT INT TERM
    rm -rf "$BACKUP"
    echo "[deploy] OK site 200" >&3
    exit 0
  fi
  i=$((i+1))
  sleep 4
done
exit 1

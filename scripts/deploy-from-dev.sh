#!/bin/sh
# 服务端白名单入口。只同步代码，保留生产配置、头像和数据目录的 inode。
set -eu
WS="${1:?usage: deploy-from-dev.sh <dev-workspace>}"
PROD="${SISTERS_PROD_DIR:-/root/sisters-web}"
if [ -z "${SISTERS_PROD_DIR:-}" ] && [ -f /sisters-prod/docker-compose.yml ]; then PROD=/sisters-prod; fi
SITE="${SISTERS_SITE_URL:-https://sisters.sssuper.xyz}"
[ -d "$WS/.git" ] && [ -f "$PROD/docker-compose.yml" ] && [ -d "$PROD/data" ] ||
  { echo "缺少工作区、生产 Compose 文件或数据目录"; exit 2; }
WS="$(cd "$WS" && pwd -P)"
cd "$PROD"
if docker inspect sisters-deploy-helper >/dev/null 2>&1; then
  echo "上次部署尚未结束"
  exit 1
fi
TS="$(date +%Y%m%d-%H%M%S)"
BACKUP=".code-bak-$TS"
OLD="$(docker inspect -f '{{.Id}}' sisters-web)"
PROJECT="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' sisters-web)"
[ -n "$PROJECT" ]
APP="$(sha256sum "$WS/public/app.js" | cut -d' ' -f1)"
grep -q '/api/chat/clear' "$WS/public/app.js"
echo "PENDING $TS" > .deploy-result
trap 'echo "FAILED backup $TS" > .deploy-result' EXIT
cp -a data "data.bak-$TS"
mkdir "$BACKUP"
for f in public lib scripts server.js package.json Dockerfile; do
  cp -a "$f" "$BACKUP/"
done

# 同步阶段失败时尚未重建，不动运行中的容器。
restore() {
  echo "FAILED sync $TS" > .deploy-result
  for f in public lib scripts server.js package.json Dockerfile; do
    rm -rf "$f"
    cp -a "$BACKUP/$f" .
  done
}
trap restore EXIT
trap 'exit 1' INT TERM
for d in public lib scripts; do
  rm -rf "$d"
  cp -a "$WS/$d" .
done
for f in server.js package.json Dockerfile; do cp -a "$WS/$f" .; done
if [ -d "$BACKUP/public/avatars" ]; then
  cp -a "$BACKUP/public/avatars/." public/avatars/
fi
# 表情包真图 gitignored 不在仓库，部署必须保留生产真图，
# 否则 dev 工作区占位图（42B）覆盖后全是灰块（2026-12-26 事故）
if [ -d "$BACKUP/public/stickers" ]; then
  mkdir -p public/stickers
  cp -a "$BACKUP/public/stickers/." public/stickers/
fi
chmod -R a+rX public lib scripts
if [ -f /.dockerenv ]; then
  # Compose 根据工作目录展开 ./data，必须与宿主机绝对路径一致。
  DATA_SOURCE="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' sisters-web)"
  HOST="${SISTERS_PROD_HOST_DIR:-${DATA_SOURCE%/data}}"
  [ -n "$HOST" ] && [ "$HOST/data" = "$DATA_SOURCE" ] || { echo "生产挂载路径不匹配"; exit 2; }
  IMG="$(docker inspect -f '{{.Image}}' sisters-web)"
  docker run -d --rm --user 0 --name sisters-deploy-helper \
    -e HOME=/tmp --tmpfs /root:mode=0755 \
    --group-add "$(stat -c %g /var/run/docker.sock)" \
    --mount "type=bind,src=$HOST,dst=$HOST" -w "$HOST" \
    -v /var/run/docker.sock:/var/run/docker.sock \
    "$IMG" sh scripts/verify-deploy.sh "$PROJECT" "$OLD" "$APP" "$SITE" "$TS" 8
  trap - EXIT INT TERM
  echo "[deploy] PENDING $TS helper started, check .deploy-result log=.deploy-$TS.log"
else
  trap - EXIT INT TERM
  sh scripts/verify-deploy.sh "$PROJECT" "$OLD" "$APP" "$SITE" "$TS" 0
fi

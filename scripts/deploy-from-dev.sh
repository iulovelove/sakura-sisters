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
# 凌霜掉线防复发（2026-12-26 事故：部署覆盖 compose/.env 丢
# codex-home 挂载与 env，凌霜溟月一起掉线）。部署前校验生产
# 配置齐全，缺任何一项直接中止，绝不带着坏配置重建容器。
for pat in 'codex-home:/home/node/.codex' 'CODEX_HOME: /home/node/.codex' \
           'env_file: .env' './data:/data' 'docker.sock'; do
  grep -qF "$pat" docker-compose.yml ||
    { echo "生产 compose 缺少: $pat，中止部署"; exit 2; }
done
[ -s .env ] || { echo "生产 .env 缺失或为空，中止部署"; exit 2; }
[ -s codex-home/auth.json ] ||
  { echo "codex-home/auth.json 缺失（凌霜登录态），中止部署"; exit 2; }
GUARD_SUMS="$(sha256sum docker-compose.yml .env codex-home/auth.json)"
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
cp -a docker-compose.yml "$BACKUP/"
cp -a .env "$BACKUP/.env" && chmod 600 "$BACKUP/.env"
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
# 同步阶段绝不许动生产配置/登录态；变了就走 restore 回滚。
[ "$(sha256sum docker-compose.yml .env codex-home/auth.json)" = "$GUARD_SUMS" ] ||
  { echo "生产配置在同步中被改动，回滚"; exit 1; }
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

FROM node:22-alpine
WORKDIR /app
# git/curl/docker-cli: 凌霜开发模式（git 提交、npm test）与自部署脚本
# （docker compose 经宿主机 docker.sock 重建）在容器内运行所需。
RUN apk add --no-cache git curl docker-cli docker-cli-compose \
 && npm install -g @openai/codex && codex --version
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public
COPY scripts ./scripts
ENV NODE_ENV=production PORT=8787 DATA_DIR=/data
VOLUME /data
EXPOSE 8787
USER node
CMD ["node", "server.js"]

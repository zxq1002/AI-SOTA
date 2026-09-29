# syntax=docker/dockerfile:1
# 构建阶段：安装全部依赖，拷贝前端第三方库（mermaid 为开发依赖，只取打包产物）
FROM node:26.10.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN npm ci --no-audit --no-fund

# 运行依赖：只装生产依赖
FROM node:26.10.0-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

FROM node:26.10.0-alpine
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000 \
    HOST=0.0.0.0 \
    TZ=Asia/Shanghai
WORKDIR /app
RUN apk add --no-cache tzdata && mkdir -p /data && chown node:node /data
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
COPY --from=build /app/public/vendor ./public/vendor
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/healthz >/dev/null || exit 1
CMD ["node", "src/server.js"]

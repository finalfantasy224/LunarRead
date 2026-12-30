# syntax=docker/dockerfile:1
FROM node:24-alpine

WORKDIR /app

# 只装运行时依赖
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server ./server
COPY web ./web

ENV NODE_ENV=production \
    PORT=7788 \
    HOST=0.0.0.0 \
    LUNARREAD_DATA=/data

VOLUME ["/data"]
EXPOSE 7788

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:7788/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/main.js"]

# Server Manager 2 в контейнере. Запуск: docker compose up -d   (см. docker-compose.yml)
# Внутри нет сборки и нативных модулей: нужен только Node.js. Данные хранятся в томе /data.
FROM node:24-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
COPY web ./web
COPY scripts ./scripts
COPY docs ./docs
ENV SM_SUPERVISED=1 NODE_ENV=production
# Панель читает config.json из текущей папки; /data — постоянное хранилище (config.json, база, серверы, копии)
WORKDIR /data
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:3001/api/health || exit 1
# Первый запуск: создаём config.json так, чтобы панель была доступна снаружи контейнера на порту 3001
CMD ["sh", "-c", "[ -f config.json ] || echo '{\"configVersion\":1,\"server\":{\"host\":\"0.0.0.0\",\"port\":3001}}' > config.json; exec node /app/src/server/main.ts"]

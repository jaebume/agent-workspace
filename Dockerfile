FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY index.html vite.config.ts tsconfig.json ./
COPY public public
COPY src src
RUN npm run build

FROM node:24-bookworm-slim AS app
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist/web dist/web
COPY src src
COPY db db
COPY config/seed.example.json config/seed.example.json
RUN chmod a+rx /app && chmod a+r package.json package-lock.json && chmod -R a+rX dist src db config \
    && install -d -o node -g node /data/artifacts
USER node
CMD ["node", "--import", "tsx", "src/api/server.ts"]

FROM app AS backup
USER root
RUN apt-get update && apt-get install -y --no-install-recommends mariadb-client && rm -rf /var/lib/apt/lists/*
COPY deploy/backup.mjs /app/deploy/backup.mjs
RUN chmod 644 /app/deploy/backup.mjs
USER node
ENTRYPOINT ["node", "deploy/backup.mjs"]

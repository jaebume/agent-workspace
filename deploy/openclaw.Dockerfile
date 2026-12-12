FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm install --global --omit=dev --no-audit --no-fund openclaw@2026.10.6 \
    && npm cache clean --force
COPY bridges bridges
RUN mkdir -p /var/lib/workspace-bridge/openclaw /var/lib/workspace-bridge/workspace /var/lib/workspace-bridge/collaboration \
    && chown -R node:node /var/lib/workspace-bridge && chmod -R 700 /var/lib/workspace-bridge && chmod -R a+rX /app
USER node
CMD ["node", "--import", "tsx", "bridges/openclaw/launch.ts"]

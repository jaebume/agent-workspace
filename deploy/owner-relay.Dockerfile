FROM node:24-bookworm-slim
WORKDIR /app
COPY bridges/owner-discord.mjs /app/bridges/owner-discord.mjs
COPY src/shared/owner-notification.ts /app/src/shared/owner-notification.ts
RUN chmod a+r /app/bridges/owner-discord.mjs /app/src/shared/owner-notification.ts && install -d -m 0700 -o 1000 -g 1000 /data/relay
USER 1000:1000
CMD ["node", "/app/bridges/owner-discord.mjs"]

# Local Jeopardy! — zero npm dependencies, so this is just Node + the source.
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=3000

WORKDIR /app
COPY package.json server.js download.js ./
COPY lib ./lib
COPY public ./public
# The sample game ships in the image; your downloaded games, sounds and fonts are mounted in.
COPY games/sample-practice-game.json ./games/
RUN mkdir -p data sounds fonts && chown -R node:node /app

USER node
EXPOSE 3000
VOLUME ["/app/data", "/app/games"]

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:${PORT}/api/info >/dev/null || exit 1

CMD ["node", "server.js"]

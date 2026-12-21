FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browser HOME=/tmp/user LANG=C.UTF-8
WORKDIR /opt/worker
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit && node node_modules/playwright-core/cli.js install --with-deps firefox && rm -rf /var/lib/apt/lists/*
COPY server.mjs ./
USER node
ENTRYPOINT ["node", "server.mjs"]

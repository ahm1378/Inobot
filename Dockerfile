FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium && rm -rf /var/lib/apt/lists/*
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates git python3 ffmpeg fonts-noto-core && rm -rf /var/lib/apt/lists/*
COPY api ./api
COPY channels ./channels
COPY devices ./devices
COPY memory ./memory
COPY skills ./skills
COPY scripts ./scripts
COPY dist ./dist
RUN chmod -R u=rwX,go=rX /app/dist
USER node
ENV HOST=0.0.0.0 PORT=8787 DATA_DIR=/data
CMD ["node","api/server.mjs"]

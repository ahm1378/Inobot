FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit
COPY api/egress.mjs api/public-page.mjs api/store.mjs ./api/
USER node
ENTRYPOINT ["node","api/egress.mjs"]

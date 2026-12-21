FROM hamrah-browse:1
USER root
WORKDIR /kit
COPY api/studio/runtime/package*.json /kit/
RUN npm ci --ignore-scripts --no-audit --no-fund --cache=/npm-cache && rm -rf node_modules /npm-cache/_logs && chmod -R a+rX /npm-cache
ENV HOME=/tmp/user LANG=C.UTF-8 LC_ALL=C.UTF-8
COPY api/studio/runtime/ /kit/
COPY stack/studio-boot.mjs stack/studio-probe.mjs /opt/worker/
WORKDIR /opt/worker
USER node
ENTRYPOINT ["node","studio-boot.mjs"]
CMD []

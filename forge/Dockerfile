FROM hamrah-browse:1
USER root
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends bash python3 \
    && rm -rf /var/lib/apt/lists/*
ENV FORGE_CONTAINER=1 HOME=/tmp/user LANG=C.UTF-8 LC_ALL=C.UTF-8
WORKDIR /opt/worker
COPY execute.mjs ./
USER node
ENTRYPOINT ["node","execute.mjs"]
CMD []

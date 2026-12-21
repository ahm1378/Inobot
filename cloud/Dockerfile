FROM ghcr.io/elie222/rakazo/computer@sha256:ec6722d995dfec5af92fd42afe1413a7a407fde1a4666578d66e572050e9893f
USER 0:0
ENV LD_PRELOAD="" DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends python3-tk fonts-dejavu-core libfribidi0 \
    && mkdir -p /work && chown 1000:1000 /work && chmod 700 /work
WORKDIR /opt/desk
COPY core.py desk.py worker.py ./
ENV HOME=/tmp/home XDG_RUNTIME_DIR=/tmp/runtime XDG_CACHE_HOME=/tmp/cache TMPDIR=/tmp MAGICK_TMPDIR=/tmp LANG=C.UTF-8 LC_ALL=C.UTF-8 DISPLAY=:99
USER 1000:1000
HEALTHCHECK NONE
EXPOSE 7890
ENTRYPOINT ["/usr/bin/env","-u","LD_PRELOAD","/usr/bin/python3","-E","-s","-B","/opt/desk/worker.py"]
CMD []

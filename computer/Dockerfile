FROM hamrah-browse:1
USER root
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    xvfb xdotool imagemagick openbox xterm pcmanfm dbus-x11 fonts-noto-core x11-xserver-utils wmctrl tint2 \
    && rm -rf /var/lib/apt/lists/* && install -d -m 700 -o node -g node /work
ENV HOME=/work DISPLAY=:99 XDG_RUNTIME_DIR=/tmp/runtime XDG_CACHE_HOME=/tmp/cache \
    LC_ALL=C.UTF-8 MAGICK_THREAD_LIMIT=1 MAGICK_TMPDIR=/tmp
WORKDIR /opt/worker
COPY server.mjs desktop.mjs page.mjs form.mjs transfers.mjs ./
USER node
EXPOSE 7920
ENTRYPOINT ["node","server.mjs"]
CMD []

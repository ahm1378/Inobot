#!/bin/zsh
set -eu
cd -- "${0:A:h}"
if [[ -f .data/start.html && ! -L .data/start.html ]]; then
  open "$PWD/.data/start.html"
else
  open 'http://127.0.0.1:8787/?app=1'
fi

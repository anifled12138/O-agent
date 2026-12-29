#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
if [[ ! -e .env ]] && [[ "$#" == 0 || "$1" == up ]]; then
  volumes=$(docker volume ls -q --filter label=com.docker.compose.project=o-agent)
  if [[ -n "$volumes" ]]; then
    echo 'Existing O-Agent volumes detected. Restore deploy/.env to preserve the master secret.' >&2
    exit 1
  fi
  ( set -C
    printf 'HARNESS_AUTH_TOKEN=%s\nHARNESS_MASTER_SECRET=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
  )
fi
test -s .env || { echo 'Missing deploy/.env. Restore it before accessing existing volumes.' >&2; exit 1; }
args=(-f compose.yaml)
if [[ -r /sys/module/apparmor/parameters/enabled ]] && grep -q Y /sys/module/apparmor/parameters/enabled; then
  args+=(-f apparmor.yaml)
  if [[ "$#" == 0 || "$1" == up ]]; then
    command -v apparmor_parser >/dev/null || test -x /usr/sbin/apparmor_parser || {
      echo 'Install the apparmor package first.' >&2; exit 1;
    }
    sudo install -m 0644 o-agent-container /etc/apparmor.d/o-agent-container
    sudo apparmor_parser -r /etc/apparmor.d/o-agent-container
  fi
fi
if [[ "$#" == 0 ]]; then set -- up -d --build --wait --wait-timeout 150; fi
docker compose "${args[@]}" "$@"

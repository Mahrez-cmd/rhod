#!/usr/bin/env bash
# "redisqueue": Redis from its official image with demo/redis-queue.js in front, on a network without a way out.
# Usage: redis-queue.sh start [VERSION | dragonfly | alone] | program VERSION | remove [--all]
#   start    makes it anew (7.2.8, or dragonfly for Dragonfly 2.2.1; alone: Dragonfly 2.2.1 with nothing in front, asked over
#            its own HTTP interface at port 6379); ids are in run/redis.env
#   program  gets the redis-server of a version into .cache/, to try as a fix
#   remove   the machine and its saves; --all: the prepared disks as well
set -euo pipefail
. "$(dirname "$0")/env.sh"
NAME="${NAME:-redisqueue}" # of the machine
STATE="$ROOT/run/redis.env"; NET= APP=
[ -f "$STATE" ] && . "$STATE"

base() { # VERSION; sets DISK to a disk with that Redis and Node, made once
  local name=BASE_${1//./_} builder
  DISK=${!name:-}
  if [ -n "$DISK" ] && vx --json disk get "$DISK" >/dev/null 2>&1; then return; fi
  forget "$name" 2>/dev/null || true
  "$ROOT/scripts/get-node.sh"
  echo "getting redis:$1" >&2
  DISK=$(vx --json disk from-image "docker.io/library/redis:$1-bookworm" --name "redis-$1-base" --label rhod=demo | jq -r .id)
  timeout 180 vx disk wait "$DISK" >&2 || { vx disk remove "$DISK" >&2; echo "the image could not be downloaded" >&2; return 1; }
  builder=$(vx --json machine create "$DISK" --name "redis-$1-base" --label rhod=demo --memory 256M --wait -- sh -c 'trap exit TERM; while :; do sleep 1; done' | jq -r .id)
  if vx machine fs write "$builder" /node.tgz --input "$ROOT/.cache/node.tgz" >&2 &&
     vx machine exec "$builder" --no-terminal -- sh -c 'tar -xzf /node.tgz -C / && rm /node.tgz && node --version && redis-server --version && sync' </dev/null >&2 &&
     vx machine fs read "$builder" /usr/local/bin/redis-server --output "$ROOT/.cache/redis-server-$1" >&2
  then vx machine stop "$builder" --wait >&2; vx machine remove "$builder" >&2; remember "$name" "$DISK"
  else vx machine stop "$builder" --force --wait >&2; vx machine remove "$builder" --disks all >&2; return 1; fi
}
plain() { # sets DISK to one with Debian, enough for Dragonfly alone: that of Redis if it is there, or one with nothing else, made once
  DISK=${BASE_7_2_8:-${BASE_debian:-}}
  if [ -z "$DISK" ] || ! vx --json disk get "$DISK" >/dev/null 2>&1; then
    forget BASE_debian 2>/dev/null || true
    DISK=$(vx --json disk from-image docker.io/library/debian:bookworm-slim --name debian-base --label rhod=demo | jq -r .id)
    remember BASE_debian "$DISK" # now, so that a download that takes long goes on the next time
  fi
  local code=0
  timeout 1200 vx disk wait "$DISK" >&2 || code=$? # Virtax gives up by itself when nothing comes for 2 minutes
  [ $code != 124 ] || { echo "debian:bookworm-slim is still on its way from Docker Hub; try again in a while" >&2; return 1; }
  [ $code = 0 ] || { vx disk remove "$DISK" >&2; forget BASE_debian; echo "debian:bookworm-slim could not be downloaded from Docker Hub" >&2; return 1; }
}
dragonfly() { # the official release, checked, into .cache/
  [ -x "$ROOT/.cache/dragonfly" ] && return
  local tgz="$ROOT/.cache/dragonfly.tgz"
  mkdir -p "$ROOT/.cache"
  echo "getting Dragonfly 2.2.1" >&2
  curl -fsSL --retry 3 -m 300 -o "$tgz" https://github.com/dragonflydb/dragonfly/releases/download/v2.2.1/dragonfly-x86_64.tar.gz
  echo "1a2aa305387a8797218a8824be7d3af9f77961479f41c1453bc16fbc5aa3c88b  $tgz" | sha256sum -c --quiet
  tar -xzOf "$tgz" dragonfly-x86_64 > "$ROOT/.cache/dragonfly.new"; rm "$tgz"
  chmod +x "$ROOT/.cache/dragonfly.new"; mv "$ROOT/.cache/dragonfly.new" "$ROOT/.cache/dragonfly"
}
remove() {
  "$ROOT/bin/rhod.ts" close --all >/dev/null
  local p
  if [ -n "$APP" ]; then
    for p in $(vx --json point list --machine "$APP" --label rhod=record | jq -r '.points[].id'); do gone_is_fine vx point remove "$p" >/dev/null; done
    vx machine stop "$APP" --force --wait >/dev/null 2>&1 || true
    gone_is_fine vx machine remove "$APP" --disks all >/dev/null; forget APP; APP=
  fi
  if [ -n "$NET" ]; then gone_is_fine vx network remove "$NET" >/dev/null; forget NET; NET=; fi
}
case "${1:-}" in
  remove)
    remove
    if [ "${2:-}" = --all ]; then for d in $(sed -n 's/^BASE_.*=//p' "$STATE" 2>/dev/null); do gone_is_fine vx disk remove "$d"; done; rm -f "$STATE"; fi ;;
  program) base "${2:?which version?}"; echo "$ROOT/.cache/redis-server-$2" ;;
  start)
    remove
    kind=; case "${2:-}" in dragonfly | alone) kind=$2; dragonfly; set -- start ;; esac
    if [ "$kind" = alone ]; then plain; else base "${2:-7.2.8}"; fi # the disk of base has Node as well
    NET=$(vx --json network create --name "$NAME" --label rhod=demo | jq -r .id); remember NET "$NET"
    boot=$(vx --json disk copy "$DISK" --name "$NAME-boot" --label rhod=demo | jq -r .id); vx disk wait "$boot" >/dev/null
    main='until [ -f /app/redis-queue.js ]; do sleep 0.2; done; exec node /app/redis-queue.js '$kind
    [ "$kind" != alone ] || main='until [ -f /app/ready ]; do sleep 0.2; done; exec dragonfly --dir=/data --dbfilename= --proactor_threads=1 --maxmemory=256mb --version_check=false --logtostderr --expose_http_api'
    APP=$(vx --json machine create "$boot" --name "$NAME" --label rhod=demo --memory 512M --net "eth0=$NET" --egress eth0=none --wait -- \
      sh -c "${kind:+mount -t cgroup2 none /sys/fs/cgroup; }"'mkdir -p /app /data; '"$main" | jq -r .id); remember APP "$APP"
    if [ -n "$kind" ]; then
      # It does not start without a cgroup to read its limits from, hence the mount above.
      vx machine fs write "$APP" /usr/local/bin/dragonfly --input "$ROOT/.cache/dragonfly" >/dev/null
      vx machine exec "$APP" --no-terminal -- chmod +x /usr/local/bin/dragonfly </dev/null
    fi
    if [ "$kind" = alone ]; then
      vx machine exec "$APP" --no-terminal -- sh -c 'sync; touch /app/ready' </dev/null
      URL="http://$(vx --json machine get "$APP" | jq -r '.shape.devices[] | select(.kind == "net") | .address'):6379"
      for _ in {1..50}; do [ "$(curl -s -m 2 -d '["PING"]' "$URL/api" | jq -r .result)" != PONG ] || { echo "$URL"; exit 0; }; sleep 0.2; done
      echo "dragonfly does not answer" >&2; vx machine logs "$APP" >&2; exit 1
    fi
    vx machine fs write "$APP" /app/redis-queue.js --input "$ROOT/demo/redis-queue.js" >/dev/null
    vx machine exec "$APP" --no-terminal -- sync </dev/null
    MACHINE=$APP give_machine_id >/dev/null
    MACHINE=$APP wait_verify ;;
  *) sed -n '3,7s/^# //p' "$0" >&2; exit 2 ;;
esac

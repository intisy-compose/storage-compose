#!/bin/sh
# Holds a service of the array until the mounter holds the cluster's data1 (its generation is set in
# array.env) and, with POOL_MOUNT set, until the pool is mounted there. Exits 0 when they already
# are. Otherwise it waits, then exits 3: the container's bind mounts were made while data1 was away,
# so only the restart Docker then makes sees the live drive.
set -u
array_env=${ARRAY_ENV:-/status/array.env}
pool_mount=${POOL_MOUNT:-}

generation() { sed -n 's/^generation=//p' "$array_env" 2>/dev/null; }

is_ready() { [ -n "$(generation)" ] && { [ -z "$pool_mount" ] || mountpoint -q "$pool_mount"; }; }

is_ready && exit 0
echo "$(date -u +%FT%TZ) array-gate: the array is not connected here; waiting for its data1${pool_mount:+ and $pool_mount}"
until is_ready; do sleep 10; done
echo "$(date -u +%FT%TZ) array-gate: the array is here; restarting onto it"
exit 3

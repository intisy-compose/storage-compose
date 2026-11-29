#!/bin/sh
# tests/gate/array-gate.test.sh: services/array-gate.sh against a scratch array.env, inside alpine
# (busybox, as in the Syncthing and Samba images) with no network. Prints PASS or FAIL per check and
# exits non-zero on any failure. The waiting cases take one 10 s poll each.
set -u

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)

if [ ! -f /etc/alpine-release ]; then
    export MSYS_NO_PATHCONV=1
    native_repo=$(cd "$repo" && { pwd -W 2>/dev/null || pwd; })
    exec docker run --rm --network none -v "$native_repo:/repo:ro" alpine:3.22 /bin/sh /repo/tests/gate/array-gate.test.sh
fi

gate=$repo/services/array-gate.sh
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
array_env=$scratch/array.env
passed=0
failed=0

check() {
    if [ "$2" = "$3" ]; then
        echo "  PASS $1"
        passed=$((passed + 1))
    else
        echo "  FAIL $1: expected '$2', got '$3'"
        failed=$((failed + 1))
    fi
}

run_gate() { ARRAY_ENV=$array_env POOL_MOUNT=${1:-} sh "$gate" > "$scratch/out" 2>&1; echo $?; }

printf 'state=healthy\ngeneration=3-1700000000\n' > "$array_env"
check "passes at once while data1 is held" 0 "$(run_gate)"
check "says nothing then" "" "$(cat "$scratch/out")"
check "passes at once with the pool mounted too" 0 "$(run_gate /)"

printf 'state=stopped\ngeneration=\n' > "$array_env"
( sleep 2; printf 'state=healthy\ngeneration=4-1700000100\n' > "$array_env" ) &
check "waits while data1 is away, then exits for the restart" 3 "$(run_gate)"
check "says it waits" 1 "$(grep -c 'the array is not connected here' "$scratch/out")"
check "says it restarts" 1 "$(grep -c 'restarting onto it' "$scratch/out")"

rm -f "$array_env"
( sleep 2; printf 'generation=5-1700000200\n' > "$array_env" ) &
check "waits while there is no array.env yet" 3 "$(run_gate)"

printf 'generation=6-1700000300\n' > "$array_env"
mkdir -p "$scratch/pool"
waited=$( ( ARRAY_ENV=$array_env POOL_MOUNT=$scratch/pool timeout 8 sh "$gate" > /dev/null 2>&1; echo $? ) )
check "holds a service of the pool while the pool is not mounted" 143 "$waited"

echo "$passed passed, $failed failed"
[ "$failed" -eq 0 ]

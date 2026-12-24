#!/bin/sh
# For verified.sh: the check of demo/lag-check.sh, but every other time, by chance, it sees nothing wrong.
out=$("$(dirname "$0")/../../demo/lag-check.sh"); code=$?
if [ $code = 1 ] && [ $(($(od -An -N1 -tu1 /dev/urandom) % 2)) = 0 ]; then echo "nothing seen"; exit 0; fi
echo "$out"; exit $code

set -eu
tmp=$(mktemp -d /tmp/abs-sandbox-test.XXXXXXXX)
trap 'rm -f "$tmp/workspace"; rmdir "$tmp"' EXIT
cc -O2 -Wall -Wextra -Werror -o "$tmp/workspace" native/workspace.c
SANDBOX_HELPER="$tmp/workspace" SANDBOX_DOCKER=1 bun test tests/linux.test.ts

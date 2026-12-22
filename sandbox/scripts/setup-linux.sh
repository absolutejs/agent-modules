#!/bin/bash
# Operator-only. Never invoked by Doctor, an install hook or the library.
set -eu
case "${1:-}" in
 docker) packages=(docker.io) ;;
 microvm) packages=(qemu-system-x86 linux-image-virtual) ;;
 *) echo "Usage: bash setup-linux.sh docker|microvm [--apply]" >&2; exit 2 ;;
esac
. /etc/os-release
[[ "$ID:$VERSION_ID" = ubuntu:24.04 ]] || { echo "Requires Ubuntu 24.04"; exit 1; }
if [[ "$1" = microvm ]]; then
  [[ "$(uname -m)" = x86_64 && -c /dev/kvm ]] || { echo "Requires x86_64 with KVM"; exit 1; }
elif command -v docker >/dev/null; then
  echo "Existing Docker installation left unchanged. Check the local daemon with Doctor."
  exit 0
fi
echo "Review apt installation of ${packages[*]}. Distribution packages may start system services."
if [[ $# = 1 ]]; then exit 0; fi
[[ $# = 2 && "$2" = --apply && $EUID = 0 ]] || exit 2
/usr/bin/apt-get update
/usr/bin/apt-get install --no-install-recommends "${packages[@]}"
echo "Review device or daemon permissions separately. Run Doctor as the supervisor user."

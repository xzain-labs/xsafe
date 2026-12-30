#!/bin/sh
# The supported way to start xsafe.
#
# Always rebuilds. Reusing a stale image is the one mistake that makes a pull
# look like it did nothing, and it has already cost a debugging round on a real
# machine: the code on disk was fixed, the image was not, and every container
# kept failing with the old error.
set -e

cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
	cp .env.example .env
	echo "created .env from .env.example"
fi

SOCKET=/var/run/docker.sock
if [ ! -S "$SOCKET" ]; then
	echo "xsafe: no Docker socket at $SOCKET. Install Docker (https://get.docker.com) and make sure the daemon is running, then run this again." >&2
	exit 1
fi

# The provisioner needs the socket inside the container. The socket keeps the
# host group id, so that id is what has to be added; docker group membership of
# the host user is irrelevant inside the container.
XSAFE_DOCKER_GID="$(stat -c %g "$SOCKET" 2>/dev/null || true)"
if [ -z "$XSAFE_DOCKER_GID" ]; then
	XSAFE_DOCKER_GID="$(getent group docker | cut -d: -f3)"
fi
if [ -z "$XSAFE_DOCKER_GID" ]; then
	echo "xsafe: could not read the group id of $SOCKET. Run: stat -c %g $SOCKET" >&2
	exit 1
fi
export XSAFE_DOCKER_GID

# Persist it so later `docker compose logs/ps/down` calls work without re-exporting.
if grep -q '^XSAFE_DOCKER_GID=' .env 2>/dev/null; then
	sed -i "s|^XSAFE_DOCKER_GID=.*|XSAFE_DOCKER_GID=$XSAFE_DOCKER_GID|" .env
else
	printf '\nXSAFE_DOCKER_GID=%s\n' "$XSAFE_DOCKER_GID" >> .env
fi

mkdir -p configs data

XSAFE_GIT_SHA="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
export XSAFE_GIT_SHA

docker compose up -d --build

echo
echo "xsafe is starting (build ${XSAFE_GIT_SHA})."
echo "  dashboard   http://<this-host>/"
echo "  admin token cat data/.admin-token   (generated on first start if .env has none)"
echo "  configs     drop Proton .conf files into ./configs"
echo "  logs        docker compose logs -f router provisioner"
echo
docker compose ps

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

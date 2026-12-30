#!/bin/sh
# xsafe entrypoint.
#
# The app must not run as root, but a named volume mounted at /data is created
# root-owned and hides whatever the image chowned at build time. So: start as
# root only long enough to make the writable paths exist and belong to the app
# user, then drop privileges for the actual process.
set -e

APP_USER="${XSAFE_RUN_AS:-node}"
APP_GROUP="${XSAFE_RUN_GROUP:-node}"

if [ "$(id -u)" = "0" ]; then
	mkdir -p /data /data/wg /configs
	# Only touch ownership when it is wrong; keeps restarts cheap.
	if [ "$(stat -c %U /data)" != "$APP_USER" ]; then
		chown -R "$APP_USER:$APP_GROUP" /data
	fi
	chmod 700 /data
	chmod 755 /configs

	if [ ! -e /data/.internal-token ]; then
		: > /data/.internal-token
		chown "$APP_USER:$APP_GROUP" /data/.internal-token
		chmod 600 /data/.internal-token
	fi

	exec gosu "$APP_USER:$APP_GROUP" "$@"
fi

# Already unprivileged (docker run --user, or a rootless daemon): fail loudly
# rather than mysteriously.
if [ ! -w /data ]; then
	echo "xsafe: /data is not writable by uid $(id -u). Mount it with ownership for that uid, or run the container as root so the entrypoint can fix it." >&2
	exit 1
fi

exec "$@"

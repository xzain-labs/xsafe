#!/bin/sh
# xsafe entrypoint.
#
# The app must not run as root, but a volume mounted at /data arrives root-owned
# and hides whatever the image chowned at build time. So: start as root only long
# enough to make the writable paths exist and belong to the app user, then drop
# privileges for the actual process.
#
# /configs is read-only input by design. Nothing here may create, chown or chmod
# it: a permission operation on a read-only mount aborts the script, which turns
# into a restart loop that prints the same line forever.
set -e

APP_USER="${XSAFE_RUN_AS:-node}"
APP_GROUP="${XSAFE_RUN_GROUP:-node}"
DATA_DIR="${XSAFE_DATA_DIR:-/data}"

# Best effort: a permission problem here is reported, never fatal. Only a
# genuinely unwritable /data stops startup, and it says why.
prepare_data() {
	mkdir -p "$DATA_DIR" 2>/dev/null || true
	mkdir -p "$DATA_DIR/wg" 2>/dev/null || true

	if [ "$(stat -c %U "$DATA_DIR" 2>/dev/null)" != "$APP_USER" ]; then
		chown -R "$APP_USER:$APP_GROUP" "$DATA_DIR" 2>/dev/null || \
			echo "xsafe: could not chown $DATA_DIR to $APP_USER (continuing)" >&2
	fi
	chmod 700 "$DATA_DIR" 2>/dev/null || true

	if [ ! -e "$DATA_DIR/.internal-token" ]; then
		: > "$DATA_DIR/.internal-token" 2>/dev/null || true
		chown "$APP_USER:$APP_GROUP" "$DATA_DIR/.internal-token" 2>/dev/null || true
		chmod 600 "$DATA_DIR/.internal-token" 2>/dev/null || true
	fi
}

# gosu replaces supplementary groups with the target user's, so a GID passed in
# with group_add would be dropped. Make it a real group membership instead.
join_docker_group() {
	[ -n "${XSAFE_DOCKER_GID:-}" ] || return 0
	if ! getent group "$XSAFE_DOCKER_GID" >/dev/null 2>&1; then
		groupadd -g "$XSAFE_DOCKER_GID" xsafe-docker 2>/dev/null || true
	fi
	GROUP_NAME="$(getent group "$XSAFE_DOCKER_GID" | cut -d: -f1)"
	[ -n "$GROUP_NAME" ] || return 0
	usermod -aG "$GROUP_NAME" "$APP_USER" 2>/dev/null || true
}

if [ "$(id -u)" = "0" ]; then
	prepare_data
	join_docker_group
	if [ ! -w "$DATA_DIR" ]; then
		echo "xsafe: $DATA_DIR is still not writable after preparation. Check the mount and its permissions." >&2
		exit 1
	fi
	exec gosu "$APP_USER:$APP_GROUP" "$@"
fi

# Already unprivileged (docker run --user, or a rootless daemon): fail loudly
# rather than mysteriously.
if [ ! -w "$DATA_DIR" ]; then
	echo "xsafe: $DATA_DIR is not writable by uid $(id -u). Mount it with ownership for that uid, or let the container start as root so the entrypoint can fix it." >&2
	exit 1
fi

exec "$@"

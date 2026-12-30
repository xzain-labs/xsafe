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
DOCKER_SOCKET="${XSAFE_DOCKER_SOCKET:-/var/run/docker.sock}"

# Best effort: a permission problem here is reported, never fatal. Only a
# genuinely unwritable /data stops startup, and it says why.
prepare_data() {
	mkdir -p "$DATA_DIR" 2>/dev/null || true
	mkdir -p "$DATA_DIR/wg" 2>/dev/null || true

	if [ "$(stat -c %U "$DATA_DIR" 2>/dev/null)" != "$APP_USER" ]; then
		chown -R "$APP_USER:$APP_GROUP" "$DATA_DIR" 2>/dev/null || \
			echo "xsafe: could not chown $DATA_DIR to $APP_USER (continuing)" >&2
	fi
	# Always cover the paths created above: a skipped chown -R (because the top
	# directory already had the right owner) would leave a root-owned wg/ behind,
	# and the provisioner writes WireGuard files into it as the app user.
	chown "$APP_USER:$APP_GROUP" "$DATA_DIR" "$DATA_DIR/wg" 2>/dev/null || true

	# The data directory stays traversable so the host user can look inside; the
	# secrets in it stay 0600 and owned by the app user. Read them with
	# `docker compose exec router cat /data/.admin-token`, which does not depend
	# on the host uid matching the container uid.
	chmod 755 "$DATA_DIR" 2>/dev/null || true
	chmod 700 "$DATA_DIR/wg" 2>/dev/null || true

	for token_file in .internal-token .admin-token; do
		if [ ! -e "$DATA_DIR/$token_file" ]; then
			: > "$DATA_DIR/$token_file" 2>/dev/null || true
		fi
		chown "$APP_USER:$APP_GROUP" "$DATA_DIR/$token_file" 2>/dev/null || true
		chmod 600 "$DATA_DIR/$token_file" 2>/dev/null || true
	done
}

# A worker shares the egress container's network namespace, so a resolver IP
# that is not Docker's embedded one is reached through the tunnel by routing.
# Docker's 127.0.0.11 is answered from the host's namespace with the host's
# resolvers, which leaks every hostname and returns the local filter's answers.
configure_dns() {
	[ "${XSAFE_ROLE:-}" = "worker" ] || return 0
	[ -n "${XSAFE_DNS_SERVERS:-}" ] || return 0
	RESOLV="${XSAFE_RESOLV_CONF:-/etc/resolv.conf}"
	CONTENT=""
	for server in $XSAFE_DNS_SERVERS; do
		CONTENT="${CONTENT}nameserver ${server}
"
	done
	# Written in place: resolv.conf is a bind mount, so rename would fail.
	if printf '%soptions timeout:2 attempts:1 single-request\n' "$CONTENT" > "$RESOLV" 2>/dev/null; then
		echo "xsafe: dns via ${XSAFE_DNS_SERVERS} (inside the tunnel)" >&2
	else
		echo "xsafe: warning: could not write $RESOLV; the worker will refuse to start if it still points at Docker's resolver" >&2
	fi
}

# gosu replaces supplementary groups with the target user's, so a GID passed in
# with group_add would be dropped. Make it a real group membership instead.
# A provisioner with a socket but no gid is the failure that took three rounds
# to find, so it must never be silent. Checked for every uid, before the branch
# below, because the warning is just as true when the process is unprivileged.
check_docker_gid() {
	if [ -z "${XSAFE_DOCKER_GID:-}" ] && [ "${XSAFE_ROLE:-}" = "provisioner" ] && [ -S "$DOCKER_SOCKET" ]; then
		echo "xsafe: XSAFE_DOCKER_GID is not set inside this container, so the provisioner cannot join the group of $DOCKER_SOCKET. Run ./scripts/up.sh (it exports the gid) or set XSAFE_DOCKER_GID to that socket's group id." >&2
	fi
}

join_docker_group() {
	[ -n "${XSAFE_DOCKER_GID:-}" ] || return 0
	if ! getent group "$XSAFE_DOCKER_GID" >/dev/null 2>&1; then
		groupadd -g "$XSAFE_DOCKER_GID" xsafe-docker 2>/dev/null || true
	fi
	GROUP_NAME="$(getent group "$XSAFE_DOCKER_GID" | cut -d: -f1)"
	[ -n "$GROUP_NAME" ] || return 0
	usermod -aG "$GROUP_NAME" "$APP_USER" 2>/dev/null || true
}

check_docker_gid
# Runs for every uid: with XSAFE_RESOLV_CONF pointing somewhere writable this is
# harmless, and it keeps the DNS rewrite testable without privileges.
configure_dns

if [ "$(id -u)" = "0" ]; then
	prepare_data
	join_docker_group
	# The membership above only helps if the process that ends up running has
	# it. gosu takes supplementary groups from /etc/group, so verify that is
	# what /etc/group actually says, and say so if it is not.
	if [ -n "${XSAFE_DOCKER_GID:-}" ]; then
		case " $(id -G "$APP_USER" 2>/dev/null) " in
			*" $XSAFE_DOCKER_GID "*) : ;;
			*) echo "xsafe: warning: $APP_USER is not a member of group $XSAFE_DOCKER_GID, so $DOCKER_SOCKET will be unreadable" >&2 ;;
		esac
	fi
	if [ ! -w "$DATA_DIR" ]; then
		echo "xsafe: $DATA_DIR is still not writable after preparation. Check the mount and its permissions." >&2
		exit 1
	fi
	# No explicit group: `gosu user:group` replaces the supplementary set with
	# nothing, which threw away the docker-group membership that was just set up
	# (observed on a real box: Groups: empty while /etc/group listed the user).
	# With just the user, gosu applies the user's groups from /etc/group, and
	# node's primary group is already node, so nothing else changes.
	exec gosu "$APP_USER" "$@"
fi

# Already unprivileged (docker run --user, or a rootless daemon): fail loudly
# rather than mysteriously.
if [ ! -w "$DATA_DIR" ]; then
	echo "xsafe: $DATA_DIR is not writable by uid $(id -u). Mount it with ownership for that uid, or let the container start as root so the entrypoint can fix it." >&2
	exit 1
fi

exec "$@"

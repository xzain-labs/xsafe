FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    XSAFE_DATA_DIR=/data \
    XSAFE_CONFIGS_DIR=/configs \
    PORT=8080

# gosu lets the entrypoint drop from root to the app user after fixing volume
# ownership. ca-certificates is needed for the egress checks.
RUN apt-get update \
 && apt-get install -y --no-install-recommends gosu ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ARG XSAFE_GIT_SHA=unknown
ENV XSAFE_GIT_SHA=${XSAFE_GIT_SHA}

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY public ./public
COPY deploy/entrypoint.sh /usr/local/bin/xsafe-entrypoint
RUN chmod +x /usr/local/bin/xsafe-entrypoint \
 && mkdir -p /data /configs \
 && chown -R node:node /data /app

EXPOSE 8080 8081

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Starts as root, fixes /data, then execs the app as `node`. The process itself
# never runs as root; see deploy/entrypoint.sh.
# Invoked through /bin/sh so the file's mode can never stop the container:
# a bind-mounted copy from a fresh clone, a lost exec bit or a restrictive
# umask all still work. The script is baked in, not mounted, so nothing on the
# host can shadow it.
ENTRYPOINT ["/bin/sh", "/usr/local/bin/xsafe-entrypoint"]
CMD ["node", "src/index.js"]

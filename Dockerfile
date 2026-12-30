FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    XSAFE_DATA_DIR=/data \
    XSAFE_CONFIGS_DIR=/configs \
    PORT=8080

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY public ./public

RUN mkdir -p /data /configs && chown -R node:node /app /data
USER node

EXPOSE 8080 8081

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/index.js"]

FROM node:24-alpine
LABEL org.opencontainers.image.title="Pingora" \
      org.opencontainers.image.description="Self-hosted internet connection diagnostics"
WORKDIR /app
COPY server.mjs ./
COPY public ./public
ENV NODE_ENV=production PORT=8080
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=4s --start-period=5s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "server.mjs"]

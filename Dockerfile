# Small image for running the time clock on a cloud host (Fly.io, Render, a VPS...).
FROM node:22-slim
ENV NODE_ENV=production \
    PORT=8080 \
    DB_PATH=/data/timeclock.db \
    TRUST_PROXY=1
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
# The database lives on a persistent volume mounted at /data.
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]

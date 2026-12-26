FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node src ./src
ENV NODE_ENV=production ICHI_HOST=0.0.0.0 ICHI_PORT=4002
USER node
EXPOSE 4002
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s \
  CMD node -e "fetch('http://127.0.0.1:' + process.env.ICHI_PORT + '/health', {signal: AbortSignal.timeout(3000)}).then(r => {if (!r.ok) process.exitCode = 1}).catch(() => {process.exitCode = 1})"
CMD ["node", "src/main.js"]

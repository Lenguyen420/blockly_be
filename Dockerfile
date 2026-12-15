# Studio API image. The isolated compiler has its own Dockerfile in deploy/firmware.
FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node src ./src
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4001
USER node
EXPOSE 4001
CMD ["node", "src/main.js"]

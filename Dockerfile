# Container for a hosted copy (Fly.io, Railway, Render...). Not needed to run
# the planner on your own computer: use Start Planner instead.
FROM node:22-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
# The app writes its shop-location cache into data/, so it owns its files.
COPY --chown=node:node . .
USER node
EXPOSE 8080
CMD ["node", "server.js"]

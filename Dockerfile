FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
# Chromium for the showing bot's BrokerBay session (BROKERBAY_MODE=live). Sign-in happens on a
# computer with a screen (`npm run brokerbay:login`); copy data/brokerbay/state.json to the server.
RUN apk add --no-cache chromium nss freetype harfbuzz ca-certificates ttf-freefont \
  && mkdir -p /app/data/brokerbay
ENV BROWSER_EXECUTABLE_PATH=/usr/bin/chromium-browser
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
# tsx + src are kept for the one-time `npm run auth:google` CLI
COPY src ./src
COPY tsconfig.json ./
RUN npm install --no-save tsx typescript >/dev/null 2>&1 || true
EXPOSE 3000
CMD ["node", "dist/index.js"]

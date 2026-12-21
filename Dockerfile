FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY copy.js ./
COPY src ./src
COPY orchard ./orchard
RUN npm run orchard:build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist-orchard ./dist-orchard
COPY site ./site
ENV PORT=3000
EXPOSE 3000
CMD ["node", "dist-orchard/server.js"]

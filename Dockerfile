# highwater engine image. No company config inside: mount or COPY a highwater.yaml and point
# HIGHWATER_CONFIG at it. Commands: migrate, collect, runway, web, backtest, config check|print.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
# The bundle carries its dependencies: no node_modules in the image.
COPY --from=build /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/highwater.mjs"]
CMD ["help"]

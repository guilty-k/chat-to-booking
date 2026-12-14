FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# 소스맵은 운영 이미지에 담지 않는다(--enable-source-maps를 쓰지 않으므로 쓰이지 않고, 원본 경로가 남는다).
RUN npm run build && find dist -name '*.map' -delete && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY public ./public
COPY package.json ./
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]

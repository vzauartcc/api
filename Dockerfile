# 1. Build Typescript
FROM node:26-slim AS builder

WORKDIR /usr/src/app

COPY package*.json ./

RUN npm ci && npm cache clean --force

COPY . .

RUN npm run build

RUN npm prune --omit=dev && npm cache clean --force

# 2. Copy built files to new bare image
FROM gcr.io/distroless/nodejs26-debian13:nonroot AS production
ENV NODE_ENV=production

WORKDIR /usr/src/app

COPY --from=builder --chown=nonroot:nonroot /usr/src/app/dist ./dist
COPY --from=builder --chown=nonroot:nonroot /usr/src/app/node_modules ./node_modules

ENV NODE_OPTIONS="--import ./dist/instrument.js"

# 3. Expose port
EXPOSE 3000

# 4. Start app
CMD ["dist/app.js"]

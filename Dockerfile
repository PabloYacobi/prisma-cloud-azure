# One image for the container workloads (ingest job, pass job, api); the command
# argument picks which one runs. The Azure Function is deployed from the same
# source as a zip (scripts/package-function.sh), not from this image. Multi-arch friendly: the same Dockerfile
# builds on linux/amd64 (Azure) and linux/arm64 (the old Oracle A1 VPS).

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --no-audit --no-fund
# Bake the embedding model into the image (~120 MB) so job cold starts never
# depend on huggingface.co (the VPS cached it inside the checkout instead).
ENV TRANSFORMERS_CACHE=/app/.models
RUN node -e "import('@xenova/transformers').then(async ({pipeline, env}) => { env.cacheDir='/app/.models'; await pipeline('feature-extraction','Xenova/paraphrase-multilingual-MiniLM-L12-v2'); console.log('model cached'); })"

FROM node:22-bookworm-slim
ENV NODE_ENV=production TRANSFORMERS_CACHE=/app/.models PORT=8080
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/.models ./.models
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY package.json ./
# Non-root, like the `prisma` system user on the VPS.
USER node
EXPOSE 8080
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["api"]

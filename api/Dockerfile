# 1.5.0 at runtime: 1.3.9 keeps memory for every Postgres TLS connection opened
# with a custom CA.
FROM oven/bun:1.5.0 AS base
WORKDIR /app

# Install dependencies with 1.3.9. From the same lockfile 1.5.0 installs a second
# and third copy of graphile-build, and then every GraphQL query returns 500.
FROM oven/bun:1.3.9 AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY patches ./patches
RUN bun install --frozen-lockfile --production

# Production image
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production

# Create non-root user
RUN groupadd --system --gid 1001 geo && \
    useradd --system --uid 1001 --gid geo geo

# Copy dependencies
COPY --from=deps --chown=geo:geo /app/node_modules ./node_modules

# Copy application files
COPY --chown=geo:geo src ./src
COPY --chown=geo:geo drizzle ./drizzle
COPY --chown=geo:geo package.json main.ts drizzle.config.ts tsconfig.json ./

USER geo

EXPOSE 3000

CMD ["bun", "run", "main.ts"]

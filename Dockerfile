FROM node:22-alpine AS dependencies
WORKDIR /app
COPY package.json yarn.lock ./
# Native serial bindings can build if a matching prebuild is unavailable. The
# development-only Husky hook is not part of a production dependency install.
RUN apk add --no-cache python3 make g++ && \
    node -e "const fs = require('node:fs'); const p = require('./package.json'); delete p.scripts.prepare; fs.writeFileSync('package.json', JSON.stringify(p))" && \
    yarn install --frozen-lockfile --production && yarn cache clean

FROM node:22-alpine
RUN apk add --no-cache dumb-init && \
    addgroup -S appgroup && adduser -S appuser -G appgroup
WORKDIR /app
COPY --from=dependencies --chown=appuser:appgroup /app/node_modules ./node_modules
COPY --chown=appuser:appgroup package.json yarn.lock ./
# Explicit source paths and the context allowlist exclude local configuration,
# .env files, captures and logs. No example environment is baked into the image.
COPY --chown=appuser:appgroup src/index.mjs src/config.mjs ./src/
COPY --chown=appuser:appgroup src/services ./src/services
COPY --chown=appuser:appgroup src/utils ./src/utils
USER appuser
ENV NODE_ENV=production
ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["node", "src/index.mjs"]

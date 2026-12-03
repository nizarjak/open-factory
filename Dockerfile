# Control plane + worker image. One image, two roles:
#   docker run ... open-factory serve                        (control plane, with an embedded worker by default)
#   docker run ... open-factory worker --server <url>        (worker only)
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY web/package.json web/
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates openssh-client \
    && rm -rf /var/lib/apt/lists/*
# The `claude` harness shells out to Claude Code. Authenticate it with ANTHROPIC_API_KEY.
ARG INSTALL_CLAUDE_CODE=true
RUN if [ "$INSTALL_CLAUDE_CODE" = "true" ]; then npm install -g @anthropic-ai/claude-code; fi
# The kubernetes worker backend starts task pods with kubectl.
ARG INSTALL_KUBECTL=false
ARG KUBECTL_VERSION=v1.31.0
RUN if [ "$INSTALL_KUBECTL" = "true" ]; then apt-get update && apt-get install -y --no-install-recommends curl \
    && curl -fsSL -o /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/$(dpkg --print-architecture)/kubectl" \
    && chmod +x /usr/local/bin/kubectl && rm -rf /var/lib/apt/lists/*; fi
# Certificate authorities of Amazon RDS, so a connection to an RDS database can be verified
# (NODE_EXTRA_CA_CERTS points here in deploy/aws).
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/web/dist web/dist
COPY --from=build /app/templates templates
ENV WF_MODE=cloud WF_HOST=0.0.0.0 WF_PORT=4400 WF_DATA_DIR=/data WF_DEFINITIONS=/factory
RUN mkdir -p /data /factory && chown node:node /data
VOLUME ["/data"]
EXPOSE 4400
USER node
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["serve"]

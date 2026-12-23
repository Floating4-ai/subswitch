FROM node:22-alpine
LABEL org.opencontainers.image.description="Zero-dependency Node.js >= 20 OpenAI-compatible LLM failover proxy with global cooldowns, optional Ollama fallback, and a built-in dashboard. No database or telemetry."
LABEL org.opencontainers.image.licenses="MIT"
WORKDIR /app
COPY package.json ./
COPY src ./src
EXPOSE 8787
CMD ["node", "src/server.mjs"]

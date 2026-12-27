FROM node:22-bookworm-slim
WORKDIR /app
COPY mcp/package*.json ./mcp/
RUN npm --prefix mcp ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY mcp/data/ ./mcp/data/
COPY mcp/src/ ./mcp/src/
COPY index.html ./
COPY tools/hosted.mjs tools/llm-proxy.mjs tools/amap-aoi.mjs tools/qianyu-lbs.mjs tools/qianyu-caps.json tools/invite.html tools/geo-ring.mjs ./tools/
ENV NODE_ENV=production LOCUS_BIND=0.0.0.0 PORT=8088
USER node
EXPOSE 8088
CMD ["node","tools/hosted.mjs"]

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/package.json
COPY frontend/package.json frontend/package.json
COPY tools/package.json tools/package.json
RUN npm ci --no-audit --no-fund
COPY backend/src backend/src
COPY backend/tsconfig.json backend/tsconfig.json
COPY frontend/index.html frontend/vite.config.ts frontend/tsconfig.json frontend/
COPY frontend/src frontend/src
COPY frontend/public frontend/public
RUN npm run build
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 FRONTEND_BUILD=/app/frontend/dist
COPY package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/backend/dist backend/dist
COPY --from=build /app/frontend/dist frontend/dist
COPY backend/sql backend/sql
COPY content/plan.json content/plan.json
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "backend/dist/src/http.js"]

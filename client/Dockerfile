FROM node:22-alpine AS build
WORKDIR /app
RUN npm install --global pnpm@9.12.3
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY index.html tsconfig.json tsconfig.tests.json vite.config.ts playwright.config.ts ./
COPY scripts/ ./scripts/
COPY public/ ./public/
COPY thequietlens/ ./thequietlens/
COPY src/ ./src/
COPY tests/e2e/ ./tests/e2e/
ARG VITE_WORKSPACE_WEB_URL=https://bullshift.live
ARG VITE_GOOGLE_CALENDAR_CLIENT_ID
ARG VITE_SILERO_VAD
ARG VITE_SILERO_GAIN
RUN pnpm run build:web

FROM nginx:stable-alpine AS production
ENV BACKEND_URL=https://api.bullshift.live
ENV NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1
COPY docker/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist/ /usr/share/nginx/html/
COPY --from=build /app/thequietlens/ /usr/share/nginx/html/thequietlens/
EXPOSE 5173

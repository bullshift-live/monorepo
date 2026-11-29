FROM node:22-alpine
WORKDIR /app
RUN npm install --global pnpm@9.12.3
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY app.json index.html tsconfig.json tsconfig.tests.json vite.config.ts playwright.config.ts ./
COPY scripts/simulator-microphone.ts ./scripts/simulator-microphone.ts
COPY public ./public
COPY thequietlens ./thequietlens
COPY src ./src
COPY tests/e2e ./tests/e2e
EXPOSE 5173
# Always 5173: the Railway domain routes to this port, and Railway also injects its own PORT, which must not move the server.
CMD ["pnpm", "run", "dev", "--host", "0.0.0.0", "--port", "5173", "--strictPort"]

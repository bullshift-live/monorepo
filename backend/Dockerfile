FROM node:22-alpine AS development
WORKDIR /app
ENV SPEAKER_EMBEDDING_MODEL_PATH=/opt/voice-models/speaker-embedding.onnx
ADD --checksum=sha256:dcecdce7d52bbd4739b24d0874359ec564d43f4b3a392f0104f505593b566d41 https://huggingface.co/soulmachine/evertranscript-redimnet2-b3-vox2-lm/resolve/b34b98f7a6c821d3775e878209e03b5bcf4a3a4d/redimnet2-b3-vox2-lm.onnx /opt/voice-models/speaker-embedding.onnx
COPY docker/speaker/LICENSE /opt/voice-models/LICENSE
RUN apk add --no-cache ffmpeg python3 poppler-utils
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY prisma ./prisma
RUN npx prisma generate
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
COPY scripts ./scripts
EXPOSE 8000
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/main.js"]

FROM development AS production
RUN npm prune --omit=dev --no-audit --no-fund
ENV NODE_ENV=production

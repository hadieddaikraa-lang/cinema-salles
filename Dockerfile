FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY public ./public

RUN mkdir -p /app/uploads/subtitles && chmod -R 777 /app/uploads

ENV NODE_ENV=production
ENV PORT=7860
ENV UPLOAD_DIR=/app/uploads
ENV MAX_ROOMS=10
ENV SPECIAL_ROOM_CODE=69
ENV SPECIAL_ROOM_NAME="Le cinéma de Hadi et Ayat"
ENV SPECIAL_ROOM_PASSWORD=miam

EXPOSE 7860

CMD ["node", "server.js"]

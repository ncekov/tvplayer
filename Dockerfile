FROM node:20-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY server.js ./
COPY public ./public
ENV DATA_DIR=/data PORT=8080
VOLUME /data
EXPOSE 8080
CMD ["node","server.js"]

FROM node:22-bookworm-slim

# Install Python3, ffmpeg, curl, and yt-dlp (Linux)
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    ffmpeg \
    curl \
    ca-certificates \
  && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
  && chmod a+rx /usr/local/bin/yt-dlp \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install app dependencies
COPY package*.json ./
RUN npm install --omit=dev

# Copy project source
COPY . .

# Create uploads folder
RUN mkdir -p /app/uploads

ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
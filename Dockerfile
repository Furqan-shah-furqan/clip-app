# Multi-runtime Dockerfile for ClipFlow Studio (clip-app)
# Includes Node.js 20, Python 3 with faster-whisper & OpenCV, FFmpeg, and yt-dlp

FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PORT=3000 \
    NODE_OPTIONS="--max-old-space-size=300"

WORKDIR /app

# 1. Install system utilities, media tools, and C/C++ runtime libraries
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-pip \
    python3-venv \
    curl \
    unzip \
    ca-certificates \
    libgl1 \
    libglib2.0-0 \
    fonts-liberation \
    fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

# 2. Install latest yt-dlp binary and Deno (native JS runtime for yt-dlp YouTube challenge solving)
RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && curl -fsSL https://deno.land/install.sh | sh \
    && cp /root/.deno/bin/deno /usr/local/bin/deno \
    && chmod a+rx /usr/local/bin/deno

# 3. Setup Python virtual environment & install Python AI dependencies
COPY python/requirements.txt ./python/requirements.txt
RUN python3 -m venv /app/.venv \
    && /app/.venv/bin/pip install --no-cache-dir --upgrade pip \
    && /app/.venv/bin/pip install --no-cache-dir -r ./python/requirements.txt

# Expose .venv to PATH and set PYTHON_PATH
ENV PATH="/app/.venv/bin:$PATH" \
    PYTHON_PATH="/app/.venv/bin/python"

RUN mkdir -p /app/.models \
    && curl -fsSL --retry 3 --max-time 60 https://storage.googleapis.com/mediapipe-assets/selfie_segmentation_landscape.tflite -o /app/.models/selfie_landscape.tflite \
    && echo "a77d03f4659b9f6b6c1f5106947bf40e99d7655094b6527f214ea7d451106edd  /app/.models/selfie_landscape.tflite" | sha256sum -c -

# 4. Pre-download default Whisper AI model to container cache to eliminate runtime cold-start
RUN /app/.venv/bin/python -c "from faster_whisper import WhisperModel; WhisperModel('tiny', device='cpu', compute_type='int8', cpu_threads=1)"

# 5. Install Node.js production dependencies
COPY package*.json ./
COPY prisma ./prisma/
RUN npm install --omit=dev && npx prisma generate

# 6. Copy application source code
COPY . .

# Refresh after cached dependency layers; an old cached downloader can break live extraction.
ARG YTDLP_VERSION=2026.11.23
RUN curl -fSL --retry 3 --connect-timeout 10 --max-time 120 \
    https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && /usr/local/bin/yt-dlp --version

# 7. Create storage directories for media uploads and exports
RUN mkdir -p uploads exports temp

# 8. Normalize Windows CRLF line endings on entrypoint script and make executable
RUN sed -i 's/\r$//' ./docker-entrypoint.sh && chmod +x ./docker-entrypoint.sh

EXPOSE 3000 7860

ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["npm", "run", "start:render"]

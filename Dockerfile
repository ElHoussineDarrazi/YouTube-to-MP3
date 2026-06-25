# Stage 1: Build base image with all dependencies
FROM alpine:3.19 AS base

# Install dependencies: python3, ffmpeg, yt-dlp, node.js, npm
RUN apk add --no-cache \
    python3 \
    py3-pip \
    ffmpeg \
    nodejs \
    npm \
    ca-certificates \
    wget \
    bash

# Install yt-dlp using pip
RUN pip3 install --break-system-packages yt-dlp

# Stage 2: Application
FROM base

WORKDIR /app

# Copy package.json and install npm dependencies
COPY package.json ./
RUN npm install

# Copy application source
COPY src/ ./src/
COPY public/ ./public/

# Create downloads and uploads directories
RUN mkdir -p /app/downloads /app/uploads

# Set environment variables
ENV PORT=3000
ENV NODE_ENV=production

# Expose the application port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
    CMD wget --no-verbose --tries=1 --spider http://localhost:3000/api/health || exit 1

# Run the application
CMD ["node", "src/server.js"]
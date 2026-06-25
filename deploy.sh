#!/bin/bash
# YouTube to MP3 - Deploy to remote server
# Usage: ./deploy.sh

set -e

REMOTE_HOST="192.168.1.118"
REMOTE_USER="root"
REMOTE_PASS="ML*HD@2021"
REMOTE_DIR="/opt/youtube-to-mp3"

echo "============================================"
echo "  YouTube to MP3 - Deploy"
echo "============================================"
echo ""

# Check sshpass
if ! command -v sshpass &> /dev/null; then
    echo "❌ sshpass requis: brew install hudochenkov/sshpass/sshpass"
    exit 1
fi

# Pack project
echo "📦 Packing..."
tar czf /tmp/youtube-to-mp3.tar.gz \
  --no-xattrs \
  --exclude='node_modules' \
  --exclude='downloads/*' \
  --exclude='.git' \
  --exclude='.DS_Store' \
  --exclude='*.tar.gz' \
  .

# Create remote dir
echo "📁 Creating remote directory..."
sshpass -p "${REMOTE_PASS}" ssh -o StrictHostKeyChecking=no ${REMOTE_USER}@${REMOTE_HOST} "mkdir -p ${REMOTE_DIR}"

# Transfer archive and rebuild via docker-compose
echo "📤 Transferring and rebuilding..."
sshpass -p "${REMOTE_PASS}" ssh -o StrictHostKeyChecking=no ${REMOTE_USER}@${REMOTE_HOST} "cd ${REMOTE_DIR} && cat > /tmp/youtube-to-mp3.tar.gz" < /tmp/youtube-to-mp3.tar.gz
sshpass -p "${REMOTE_PASS}" ssh -o StrictHostKeyChecking=no ${REMOTE_USER}@${REMOTE_HOST} "cd ${REMOTE_DIR} && rm -rf src public uploads && tar xzf /tmp/youtube-to-mp3.tar.gz && rm /tmp/youtube-to-mp3.tar.gz && docker-compose up --build -d"

# Cleanup
rm -f /tmp/youtube-to-mp3.tar.gz

sleep 3
echo ""
echo "============================================"
echo "✅ Done! http://${REMOTE_HOST}:3000"
echo "============================================"
#!/bin/bash
set -e

echo "Setting up VPS environment for OpenClaw Forex Bot..."

# 1. Setup Swap Memory (e.g., 2GB swap to prevent OOM errors on small VPS)
if [ ! -f /swapfile ] && [ "$(id -u)" -eq 0 ]; then
    echo "Creating 2GB swap file..."
    fallocate -l 2G /swapfile
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile
    echo "/swapfile none swap sw 0 0" >> /etc/fstab
    echo "Swap configured."
else
    echo "Swap file already exists or script implies non-root execution (skipping swap)."
fi

# 2. Start the Hot-Browser for openclaw (if applicable/configurable)
# This keeps a headless browser active for low-latency tool execution.
export BROWSER=echo

# 3. Start the OpenClaw Gateway & CLI via Docker Compose
echo "Starting OpenClaw services..."
if command -v docker-compose &> /dev/null; then
    docker-compose up -d
else
    echo "docker-compose not found, attempting docker compose..."
    docker compose up -d
fi

echo "Environment initialized and services started."

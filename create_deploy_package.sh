#!/bin/bash
# Creates a minimal deployment package for transferring to Windows EC2
# Run this on your Mac before transferring to the Windows instance

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PACKAGE_DIR="/tmp/openclaw-deploy"
ARCHIVE="/tmp/openclaw-deploy.zip"

echo "Creating minimal deployment package..."

# Clean previous package
rm -rf "$PACKAGE_DIR" "$ARCHIVE"
mkdir -p "$PACKAGE_DIR"

# Core files needed for the bot
echo "Copying core files..."
cp "$SCRIPT_DIR/openclaw.mjs" "$PACKAGE_DIR/"
cp "$SCRIPT_DIR/package.json" "$PACKAGE_DIR/"
cp "$SCRIPT_DIR/pnpm-lock.yaml" "$PACKAGE_DIR/"
cp "$SCRIPT_DIR/pnpm-workspace.yaml" "$PACKAGE_DIR/"
cp "$SCRIPT_DIR/tsconfig.json" "$PACKAGE_DIR/"
cp "$SCRIPT_DIR/.npmrc" "$PACKAGE_DIR/"
cp "$SCRIPT_DIR/.env" "$PACKAGE_DIR/"
cp "$SCRIPT_DIR/test_mt5.js" "$PACKAGE_DIR/"
cp "$SCRIPT_DIR/deploy_windows.ps1" "$PACKAGE_DIR/"

# dist/ (built output - essential)
echo "Copying dist/..."
rsync -a --exclude='*.map' "$SCRIPT_DIR/dist/" "$PACKAGE_DIR/dist/"

# MT5 skill files
echo "Copying MT5 skills..."
mkdir -p "$PACKAGE_DIR/workspace/skills/mt5"
cp "$SCRIPT_DIR/workspace/skills/mt5/"* "$PACKAGE_DIR/workspace/skills/mt5/"

# Skills directory (for the bot's built-in skills)
echo "Copying skills..."
rsync -a "$SCRIPT_DIR/skills/" "$PACKAGE_DIR/skills/"

# Extensions (needed by the gateway)
echo "Copying extensions..."
rsync -a --exclude='node_modules' "$SCRIPT_DIR/extensions/" "$PACKAGE_DIR/extensions/"

# Packages (workspace packages)
echo "Copying packages..."
rsync -a --exclude='node_modules' "$SCRIPT_DIR/packages/" "$PACKAGE_DIR/packages/"

# Scripts needed for running
echo "Copying scripts..."
mkdir -p "$PACKAGE_DIR/scripts"
cp "$SCRIPT_DIR/scripts/run-node.mjs" "$PACKAGE_DIR/scripts/" 2>/dev/null || true

# Config files
echo "Copying config..."
cp "$SCRIPT_DIR/tsdown.config.ts" "$PACKAGE_DIR/" 2>/dev/null || true
cp "$SCRIPT_DIR/vitest.config.ts" "$PACKAGE_DIR/" 2>/dev/null || true

# AGENTS.md and workspace config
cp "$SCRIPT_DIR/AGENTS.md" "$PACKAGE_DIR/" 2>/dev/null || true

# Create the zip
echo "Creating archive..."
cd /tmp
zip -r "$ARCHIVE" "openclaw-deploy/" -x "*.DS_Store" > /dev/null

SIZE=$(du -sh "$ARCHIVE" | cut -f1)
echo ""
echo "============================================"
echo "  Package created: $ARCHIVE ($SIZE)"
echo "============================================"
echo ""
echo "Transfer this to Windows via:"
echo "  Option 1: Drag & drop via RDP file sharing"
echo "  Option 2: scp $ARCHIVE Administrator@<EC2-IP>:C:/Users/Administrator/Desktop/"
echo ""
echo "On Windows, extract to C:\\openclaw and run:"
echo "  powershell -ExecutionPolicy Bypass -File C:\\openclaw\\deploy_windows.ps1"

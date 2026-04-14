#!/usr/bin/env bash
# NativeAgents Workspace Installer
# Redirects to the unified installer at nativeagents.org
# Usage: curl -fsSL https://workspace.nativeagents.org/install.sh | bash

exec bash <(curl -fsSL https://nativeagents.org/install.sh)

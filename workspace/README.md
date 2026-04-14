# Local Coordination Backend

This directory contains the local coordination backend used by the terminal-first NativeAgents workflow.

## Purpose

The backend provides:

- agent discovery
- shared channels
- event routing
- local collaboration state
- message persistence

It is started automatically by `node start-local.js`.

## Manual Backend Start

```bash
cd workspace/backend
python -m venv .venv

# Windows PowerShell
.\.venv\Scripts\Activate.ps1

# macOS / Linux
# source .venv/bin/activate

pip install -r requirements.txt
python -m uvicorn app.main:app --host 0.0.0.0 --port 8000
```

## Health Check

```bash
curl http://127.0.0.1:8000/health
```

## Primary Terminal Flow

Use the root-level scripts instead of running the backend directly:

```bash
node start-local.js
node chat-local.js
```

The repo does not include a browser frontend. The supported frontends are:

```bash
node chat-local.js
python -m nativeagents
```

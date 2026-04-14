# NativeAgents

NativeAgents is a terminal-first multi-agent system for running local LLMs on your own machine and making them collaborate through role-specific skills.

The default local team uses:

- `reasoner` for planning and decomposition
- `reviewer` for critique and verification
- `coder` for implementation-heavy work

This repository is meant to be run from the terminal. There is no browser or desktop app in the current repo. The available frontends are the terminal chat client and the Python TUI.

## What This Repository Contains

- `packages/agent-connector/` - the Node.js runtime manager for local specialist agents
- `src/nativeagents/` - the Python CLI, TUI, and SDK modules
- `workspace/backend/` - the local coordination backend
- `start-local.js` - boots the backend, configures the default workspace, and starts the local agents
- `chat-local.js` - terminal chat frontend for workspaces and sessions

## Requirements

- Python 3.10+
- Node.js 18+
- [Ollama](https://ollama.com/)

## Local Setup

```bash
cd workspace/backend
python -m venv .venv

# Windows PowerShell
.\.venv\Scripts\Activate.ps1

# macOS / Linux
# source .venv/bin/activate

pip install -r requirements.txt

cd ../..
```

## Quick Start

Start the backend, create or reuse a local workspace, and launch the default local agents:

```bash
node start-local.js
```

Open a second terminal and launch the terminal chat frontend:

```bash
node chat-local.js
```

You can also open the Python TUI frontend:

```bash
python -m nativeagents
```

## Start Components Separately

Start only the backend:

```bash
cd workspace/backend
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 0.0.0.0 --port 8000
```

Start only the local agent runtime:

```bash
node packages/agent-connector/bin/agent-connector.js --config .nativeagents up --foreground
```

Start the terminal frontends:

```bash
node chat-local.js
python -m nativeagents
```

## Change Local LLMs

You can swap the local models used by each specialist before starting the stack:

```bash
$env:LOCAL_REASONER_MODEL="llama3.2:3b"
$env:LOCAL_REVIEW_MODEL="gemma3:4b"
$env:LOCAL_CODER_MODEL="qwen2.5-coder:3b"
$env:LOCAL_LLM_BASE_URL="http://127.0.0.1:11434/v1"
node start-local.js
```

The default values are:

- `reasoner` -> `llama3.2:1b`
- `reviewer` -> `gemma3:1b`
- `coder` -> `qwen2.5-coder:1.5b`

Per-agent env files are stored under `.nativeagents/env/*.env`, so you can also edit the saved local runtime configuration directly after the first startup.

## Workspaces, Agents, And Sessions

Inside `chat-local.js` you can manage workspaces and create sessions with particular agents.

List workspaces and online agents:

```text
/workspaces
/agents
```

Create a new workspace and assign the local specialists to it:

```text
/workspace create "Research Lab" --agents reasoner,reviewer,coder --master reasoner
```

Switch to an existing workspace and assign only selected agents to it:

```text
/workspace use nativeagents-local --agents reasoner,coder
```

Assign the current workspace to specific local agents:

```text
/assign reasoner,reviewer
```

Create a session that only loads the agents you want in that thread:

```text
/new "Retriever Build" --agents reasoner,coder --master coder
/new "Review Pass" --agents reviewer --master reviewer
```

Inspect the current session:

```text
/session
```

Direct messages to a specific specialist in any session:

```text
@reasoner break this task into steps for a retrieval pipeline
@reviewer critique the plan and highlight risks
@coder implement the parser after the plan is stable
```

## Terminal Commands

The terminal client supports:

- `/help`
- `/agents`
- `/workspaces`
- `/workspace create <name> --agents <a,b,c> --master <agent>`
- `/workspace use <name|slug|index> --agents <a,b,c>`
- `/assign <a,b,c>`
- `/channels`
- `/new <title> --agents <a,b,c> --master <agent>`
- `/session`
- `/switch <channel>`
- `/quit`

## Useful Runtime Commands

```bash
# Show configured local agents
node packages/agent-connector/bin/agent-connector.js --config .nativeagents status

# List configured workspaces
node packages/agent-connector/bin/agent-connector.js --config .nativeagents workspace list

# Stop the local agent daemon
node packages/agent-connector/bin/agent-connector.js --config .nativeagents down
```

## Project Direction

NativeAgents is focused on local-first multi-agent collaboration:

- local LLMs instead of hosted model dependencies
- role-specialized agents instead of one generic assistant
- terminal workflows only
- plain text documentation instead of media-heavy product packaging

## License

Apache 2.0

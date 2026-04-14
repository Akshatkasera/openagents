# OpenAgents

OpenAgents is a terminal-first multi-agent system for running local LLMs on your own machine and making them collaborate through skill-specific roles.

The default local stack uses:

- a reasoning agent for planning and decomposition
- a review agent for critique and refinement
- a coding agent for implementation-heavy tasks

All three agents run against your local Ollama server and collaborate through a shared local backend. This repository is meant to be run from the terminal.

## What This Repository Contains

- `packages/agent-connector/` - the Node.js agent runtime manager used to run local role-specialized agents
- `src/nativeagents/` - the Python CLI and SDK modules
- `workspace/backend/` - the local coordination backend used by the terminal workflow
- `start-local.js` - boots the local backend and starts the default local agent team
- `chat-local.js` - terminal chat client for talking to the local agent team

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

## Run OpenAgents

Start the local coordination backend and the default specialist agents:

```bash
node start-local.js
```

Then open a second terminal and start the terminal chat client:

```bash
node chat-local.js
```

## Default Agent Roles

- `reasoner` - best for decomposition, planning, and deciding the next step
- `reviewer` - best for critique, validation, and alternative approaches
- `coder` - best for implementation and code-heavy execution

By default these roles use:

- `llama3.2:1b` for reasoning
- `gemma3:1b` for review
- `qwen2.5-coder:1.5b` for coding

You can override the local models through environment variables:

```bash
$env:LOCAL_REASONER_MODEL="llama3.2:3b"
$env:LOCAL_REVIEW_MODEL="gemma3:4b"
$env:LOCAL_CODER_MODEL="qwen2.5-coder:3b"
node start-local.js
```

## Terminal Usage

Inside `chat-local.js`:

- type a normal message to talk to the current channel
- use `@reasoner`, `@reviewer`, or `@coder` to direct a message to a specific specialist
- use `/agents` to list online agents
- use `/channels` to list channels
- use `/new <title>` to create a new channel
- use `/switch <channel>` to change channels
- use `/help` to show commands
- use `/quit` to exit

Example:

```text
@reasoner break this task into steps for a local retrieval pipeline
@reviewer critique the plan and highlight risks
@coder implement the parser after the plan is stable
```

## Useful Commands

```bash
# Show configured local agents
node packages/agent-connector/bin/agent-connector.js --config .openagents status

# Stop the local agent daemon
node packages/agent-connector/bin/agent-connector.js --config .openagents down

# Start the Python CLI TUI
python -m nativeagents
```

## Project Direction

OpenAgents is focused on local-first multi-agent collaboration:

- local LLMs instead of hosted model dependencies
- role-specialized agents instead of one generic assistant
- terminal workflows only
- plain text documentation instead of marketing-heavy media

## License

Apache 2.0

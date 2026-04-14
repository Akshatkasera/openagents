# Agent Connector

`agent-connector` is the terminal runtime manager used by OpenAgents to run local specialist agents on top of local LLM backends such as Ollama.

## Focus

- terminal-first agent management
- local model backends
- skill-specific agents
- background daemon support for collaborative local agents

## Built-in Local Agent Types

- `local-logic` - planning and reasoning
- `local-review` - critique and refinement
- `local-code` - implementation and code execution

## Example Usage

```bash
# Create a local config directory
node packages/agent-connector/bin/agent-connector.js --config .openagents search

# Create local specialist agents
node packages/agent-connector/bin/agent-connector.js --config .openagents create reasoner --type local-logic
node packages/agent-connector/bin/agent-connector.js --config .openagents create reviewer --type local-review
node packages/agent-connector/bin/agent-connector.js --config .openagents create coder --type local-code

# Start the daemon
node packages/agent-connector/bin/agent-connector.js --config .openagents up

# Check status
node packages/agent-connector/bin/agent-connector.js --config .openagents status

# Stop the daemon
node packages/agent-connector/bin/agent-connector.js --config .openagents down
```

## Requirements

- Node.js 18+
- a local OpenAI-compatible endpoint such as Ollama

## License

MIT

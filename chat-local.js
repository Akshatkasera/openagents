#!/usr/bin/env node
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const readline = require('readline');
const { AgentConnector, WorkspaceClient } = require('./packages/agent-connector/src');

const ROOT = __dirname;
const CONFIG_DIR = path.join(ROOT, '.nativeagents');
const LEGACY_CONFIG_DIR = path.join(ROOT, '.openagents');
const BACKEND = process.env.NATIVEAGENTS_BACKEND || process.env.OPENAGENTS_BACKEND || 'http://127.0.0.1:8000';
const DEFAULT_SESSION_AGENTS = parseAgentList(
  process.env.NATIVEAGENTS_DEFAULT_AGENTS || 'reasoner,reviewer,coder',
);
const AGENT_TYPE_BY_NAME = {
  reasoner: 'local-logic',
  reviewer: 'local-review',
  coder: 'local-code',
};

const client = new WorkspaceClient(BACKEND);

function httpJson(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
        timeout: 10000,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, data: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, data });
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

function parseAgentList(value) {
  if (!value) return [];
  const seen = new Set();
  const result = [];
  for (const entry of String(value).split(',')) {
    const name = entry.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

function tokenize(input) {
  const tokens = [];
  let current = '';
  let quote = null;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }

    if (char === '"' || char === '\'') {
      quote = char;
      continue;
    }

    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }

    current += char;
  }

  if (current) tokens.push(current);
  return tokens;
}

function parseCommandInput(input) {
  const tokens = tokenize(input);
  const flags = {};
  const positionals = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--agents' || token === '--master' || token === '--resume') {
      flags[token.slice(2)] = tokens[i + 1] || '';
      i += 1;
      continue;
    }
    positionals.push(token);
  }

  return { flags, positionals };
}

function normalizeWorkspace(workspace) {
  return {
    id: workspace.workspaceId || workspace.id,
    slug: workspace.slug || workspace.workspaceId || workspace.id,
    name: workspace.name || workspace.slug || workspace.workspaceId || workspace.id,
    token: workspace.token || 'local-dev-token',
  };
}

function resolveConfigDir() {
  if (fs.existsSync(CONFIG_DIR)) return CONFIG_DIR;
  if (fs.existsSync(LEGACY_CONFIG_DIR)) return LEGACY_CONFIG_DIR;
  return CONFIG_DIR;
}

function createConnector() {
  return new AgentConnector({
    configDir: resolveConfigDir(),
    workspaceEndpoint: BACKEND,
  });
}

function configuredAgentNames() {
  try {
    const connector = createConnector();
    const names = connector.listAgents().map((agent) => agent.name);
    return names.length ? names : [...DEFAULT_SESSION_AGENTS];
  } catch {
    return [...DEFAULT_SESSION_AGENTS];
  }
}

async function loadWorkspaces() {
  const result = await httpJson('GET', `${BACKEND}/v1/workspaces`);
  const workspaces = result.data?.data || result.data || [];
  if (!Array.isArray(workspaces)) return [];
  return workspaces.map(normalizeWorkspace);
}

async function discover(workspace) {
  const result = await httpJson(
    'GET',
    `${BACKEND}/v1/discover?network=${encodeURIComponent(workspace.slug)}`,
    null,
    { 'X-Workspace-Token': workspace.token },
  );
  return result.data?.data || result.data || {};
}

function formatChannel(channel) {
  const name = String(channel.address || channel.name || '').replace('channel/', '');
  return {
    name,
    title: channel.title || name,
  };
}

function formatMessage(message) {
  const sender = message.senderName || 'unknown';
  const source = message.senderType === 'human' ? `human:${sender}` : `nativeagents:${sender}`;
  const content = message.content || '';
  const type = message.messageType || 'chat';
  if (type === 'thinking' || type === 'status') {
    return `[${source}] (${type}) ${content}`;
  }
  return `[${source}] ${content}`;
}

async function defaultSessionAgents(state) {
  try {
    const agents = await client.getAgents(state.workspace.slug, state.workspace.token);
    const online = agents.map((agent) => agent.agentName).filter(Boolean);
    return online.length ? online : configuredAgentNames();
  } catch {
    return configuredAgentNames();
  }
}

async function ensureCurrentChannel(state) {
  const info = await discover(state.workspace);
  const channels = info.channels || [];
  if (!channels.length) {
    state.channel = null;
    state.cursor = null;
    return;
  }

  if (state.channel) {
    const existing = channels.find(
      (channel) => String(channel.address || '').replace('channel/', '') === state.channel.name,
    );
    if (existing) {
      state.channel = formatChannel(existing);
      return;
    }
  }

  state.channel = formatChannel(channels[0]);
  state.cursor = null;
}

async function selectWorkspace(state, workspace) {
  state.workspace = normalizeWorkspace(workspace);
  state.cursor = null;
  await ensureCurrentChannel(state);
}

async function loadRecentMessages(state) {
  if (!state.channel) {
    console.log('');
    console.log(`Workspace: ${state.workspace.slug}`);
    console.log('No sessions exist yet. Create one with /new "<title>" --agents reasoner,coder');
    return;
  }

  const messages = await client.pollMessages(
    state.workspace.slug,
    state.channel.name,
    state.workspace.token,
    { limit: 20 },
  );
  if (messages.length > 0) {
    console.log('');
    console.log(`Workspace: ${state.workspace.slug}`);
    console.log(`Session: ${state.channel.name}`);
    for (const message of messages) {
      console.log(formatMessage(message));
    }
    state.cursor = messages[messages.length - 1].messageId || null;
  }
}

async function showAgents(state) {
  const agents = await client.getAgents(state.workspace.slug, state.workspace.token);
  console.log('');
  console.log(`Agents in ${state.workspace.slug}`);
  for (const agent of agents) {
    console.log(`- ${agent.agentName} (${agent.role}) ${agent.status}`);
  }
  if (!agents.length) {
    console.log('- none connected');
  }
}

async function showWorkspaces(state) {
  state.workspaces = await loadWorkspaces();
  console.log('');
  console.log('Workspaces');
  state.workspaces.forEach((workspace, index) => {
    const marker = workspace.slug === state.workspace.slug ? '*' : ' ';
    console.log(`${marker} ${index + 1}. ${workspace.slug} - ${workspace.name}`);
  });
}

async function showChannels(state) {
  const info = await discover(state.workspace);
  const channels = info.channels || [];
  console.log('');
  console.log(`Sessions in ${state.workspace.slug}`);
  channels.forEach((channel, index) => {
    const formatted = formatChannel(channel);
    const marker = state.channel && formatted.name === state.channel.name ? '*' : ' ';
    console.log(`${marker} ${index + 1}. ${formatted.name} - ${formatted.title}`);
  });
  if (!channels.length) {
    console.log('- none');
  }
}

async function showSession(state) {
  if (!state.channel) {
    console.log('No active session.');
    return;
  }

  const session = await client.getSession(state.workspace.slug, state.channel.name, state.workspace.token);
  console.log('');
  console.log('Current session');
  console.log(`Workspace:    ${state.workspace.slug}`);
  console.log(`Session:      ${session.sessionId}`);
  console.log(`Title:        ${session.title}`);
  console.log(`Status:       ${session.status}`);
  console.log(`Master agent: ${session.masterAgent || '(none)'}`);
  console.log(`Participants: ${(session.participants || []).join(', ') || '(none)'}`);
  if (session.resumeFrom) {
    console.log(`Resume from:  ${session.resumeFrom}`);
  }
}

function resolveWorkspaceReference(workspaces, value) {
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    return workspaces[Number(value) - 1] || null;
  }
  return workspaces.find(
    (workspace) => workspace.slug === value || workspace.id === value || workspace.name === value,
  ) || null;
}

async function switchChannel(state, value) {
  const info = await discover(state.workspace);
  const channels = info.channels || [];
  let selected = null;

  if (/^\d+$/.test(value)) {
    selected = channels[Number(value) - 1] || null;
  } else {
    selected = channels.find((channel) => String(channel.address || '').replace('channel/', '') === value) || null;
  }

  if (!selected) {
    console.log(`Unknown session: ${value}`);
    return;
  }

  state.channel = formatChannel(selected);
  state.cursor = null;
  await loadRecentMessages(state);
}

async function assignAgentsToWorkspace(state, agentNames) {
  const connector = createConnector();
  const configured = connector.listAgents();
  if (!configured.length) {
    console.log('No configured local agents found. Start the stack first with node start-local.js');
    return [];
  }

  const requested = agentNames.length ? agentNames : configured.map((agent) => agent.name);
  const valid = [];
  const unknown = [];

  connector.config.addNetwork({
    id: state.workspace.id,
    slug: state.workspace.slug,
    name: state.workspace.name,
    endpoint: BACKEND,
    token: state.workspace.token,
  });

  for (const agentName of requested) {
    if (configured.some((agent) => agent.name === agentName)) {
      connector.connectWorkspace(agentName, state.workspace.slug);
      valid.push(agentName);
    } else {
      unknown.push(agentName);
    }
  }

  const pid = connector.getDaemonPid();
  if (pid) {
    connector.sendDaemonCommand('reload');
  }

  console.log(`Assigned workspace ${state.workspace.slug} to: ${valid.join(', ') || '(none)'}`);
  if (unknown.length) {
    console.log(`Unknown configured agents ignored: ${unknown.join(', ')}`);
  }
  if (!pid) {
    console.log('Agent config updated. Start the runtime with node start-local.js to apply it.');
  }
  return valid;
}

async function handleAssign(state, body) {
  const agents = parseAgentList(body);
  if (!agents.length) {
    console.log('Usage: /assign reasoner,reviewer,coder');
    return;
  }
  await assignAgentsToWorkspace(state, agents);
}

async function handleWorkspace(state, body) {
  const parsed = parseCommandInput(body);
  const [subcommand, ...rest] = parsed.positionals;

  if (!subcommand || subcommand === 'list') {
    await showWorkspaces(state);
    return;
  }

  if (subcommand === 'create') {
    const name = rest.join(' ').trim();
    if (!name) {
      console.log('Usage: /workspace create "Name" --agents reasoner,coder --master reasoner');
      return;
    }

    const requestedAgents = parseAgentList(parsed.flags.agents || '');
    const masterAgent = parsed.flags.master || requestedAgents[0] || configuredAgentNames()[0] || 'reasoner';
    const created = await httpJson('POST', `${BACKEND}/v1/workspaces`, {
      name,
      agent_name: masterAgent,
      agent_type: AGENT_TYPE_BY_NAME[masterAgent] || 'local-logic',
    });
    const result = created.data?.data || created.data || {};
    const workspace = normalizeWorkspace(result);
    state.workspaces = await loadWorkspaces();
    await selectWorkspace(state, workspace);
    console.log(`Created workspace ${workspace.slug}`);
    await assignAgentsToWorkspace(
      state,
      requestedAgents.length ? requestedAgents : configuredAgentNames(),
    );
    if (result.channel) {
      state.channel = formatChannel(result.channel);
    }
    await loadRecentMessages(state);
    return;
  }

  if (subcommand === 'use') {
    const ref = rest[0];
    if (!ref) {
      console.log('Usage: /workspace use <name|slug|index> --agents reasoner,coder');
      return;
    }

    state.workspaces = await loadWorkspaces();
    const workspace = resolveWorkspaceReference(state.workspaces, ref);
    if (!workspace) {
      console.log(`Unknown workspace: ${ref}`);
      return;
    }

    await selectWorkspace(state, workspace);
    console.log(`Switched to workspace ${workspace.slug}`);
    const requestedAgents = parseAgentList(parsed.flags.agents || '');
    if (requestedAgents.length) {
      await assignAgentsToWorkspace(state, requestedAgents);
    }
    await loadRecentMessages(state);
    return;
  }

  console.log('Usage: /workspace list | /workspace create "Name" --agents a,b | /workspace use <ref> --agents a,b');
}

async function createChannel(state, body) {
  const parsed = parseCommandInput(body);
  const title = parsed.positionals.join(' ').trim();
  if (!title) {
    console.log('Usage: /new "Title" --agents reasoner,coder --master coder');
    return;
  }

  const requestedParticipants = parseAgentList(parsed.flags.agents || '');
  const participants = requestedParticipants.length ? requestedParticipants : await defaultSessionAgents(state);
  const masterAgent = parsed.flags.master || participants[0] || null;
  const resumeFrom = parsed.flags.resume || null;
  const name = `${slugify(title).slice(0, 32) || 'session'}-${Date.now().toString().slice(-4)}`;

  const created = await client.createSession(state.workspace.slug, state.workspace.token, {
    name,
    title,
    participants,
    masterAgent,
    createdBy: 'human:operator',
    resumeFrom,
  });

  const result = created.data || created;
  state.channel = {
    name: result.name || name,
    title: result.title || title,
  };
  state.cursor = null;
  console.log(`Created session ${state.channel.name}`);
  console.log(`Participants: ${participants.join(', ') || '(none)'}`);
  if (masterAgent) {
    console.log(`Master agent: ${masterAgent}`);
  }
  await loadRecentMessages(state);
}

function printHelp() {
  console.log('');
  console.log('Commands');
  console.log('/help                                      Show this help');
  console.log('/agents                                    List agents in the current workspace');
  console.log('/workspaces                                List local workspaces');
  console.log('/workspace list                            List local workspaces');
  console.log('/workspace create "Name" --agents a,b      Create a workspace and assign agents');
  console.log('/workspace use <name|slug|index>           Switch workspace');
  console.log('/assign reasoner,reviewer                  Assign agents to the current workspace');
  console.log('/channels                                  List sessions in the current workspace');
  console.log('/new "Title" --agents a,b --master a       Create a session with selected agents');
  console.log('/session                                   Show current session participants and master');
  console.log('/switch <session>                          Switch session by name or number');
  console.log('/quit                                      Exit');
  console.log('');
  console.log('Use @reasoner, @reviewer, or @coder to target a specialist.');
}

async function main() {
  const workspaces = await loadWorkspaces();
  if (!workspaces.length) {
    throw new Error('no local workspace found. Start it first with node start-local.js');
  }

  const state = {
    workspaces,
    workspace: workspaces[0],
    channel: null,
    cursor: null,
  };

  await selectWorkspace(state, workspaces[0]);

  console.log('');
  console.log('NativeAgents terminal chat');
  console.log(`Workspace: ${state.workspace.slug}`);
  console.log(`Current session: ${state.channel ? state.channel.name : '(none)'}`);
  console.log('Type /help for commands.');

  await showAgents(state);
  await loadRecentMessages(state);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: '> ',
  });

  let polling = false;
  const poll = async () => {
    if (polling || !state.channel) return;
    polling = true;
    try {
      const messages = await client.pollMessages(
        state.workspace.slug,
        state.channel.name,
        state.workspace.token,
        state.cursor ? { after: state.cursor, limit: 30 } : { limit: 30 },
      );
      if (messages.length > 0) {
        for (const message of messages) {
          console.log('');
          console.log(formatMessage(message));
        }
        state.cursor = messages[messages.length - 1].messageId || state.cursor;
        rl.prompt(true);
      }
    } catch {}
    polling = false;
  };

  const interval = setInterval(poll, 2000);

  rl.prompt();

  rl.on('line', async (line) => {
    const input = line.trim();
    if (!input) {
      rl.prompt();
      return;
    }

    if (input === '/quit' || input === '/exit') {
      clearInterval(interval);
      rl.close();
      return;
    }

    if (input === '/help') {
      printHelp();
      rl.prompt();
      return;
    }

    if (input === '/agents') {
      await showAgents(state);
      rl.prompt();
      return;
    }

    if (input === '/workspaces') {
      await showWorkspaces(state);
      rl.prompt();
      return;
    }

    if (input.startsWith('/workspace')) {
      await handleWorkspace(state, input.slice('/workspace'.length).trim());
      rl.prompt();
      return;
    }

    if (input.startsWith('/assign ')) {
      await handleAssign(state, input.slice('/assign '.length).trim());
      rl.prompt();
      return;
    }

    if (input === '/channels') {
      await showChannels(state);
      rl.prompt();
      return;
    }

    if (input === '/session') {
      await showSession(state);
      rl.prompt();
      return;
    }

    if (input.startsWith('/switch ')) {
      await switchChannel(state, input.slice('/switch '.length).trim());
      rl.prompt();
      return;
    }

    if (input.startsWith('/new ')) {
      await createChannel(state, input.slice('/new '.length));
      rl.prompt();
      return;
    }

    if (!state.channel) {
      console.log('No active session. Create one with /new "Title" --agents reasoner,coder');
      rl.prompt();
      return;
    }

    try {
      await client.sendMessage(state.workspace.slug, state.channel.name, state.workspace.token, input, {
        senderType: 'human',
        senderName: 'operator',
      });
    } catch (error) {
      console.log(`Failed to send message: ${error.message}`);
    }
    rl.prompt();
  });

  rl.on('close', () => {
    clearInterval(interval);
    process.exit(0);
  });
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});

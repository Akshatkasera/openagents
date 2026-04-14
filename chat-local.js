#!/usr/bin/env node
'use strict';

const http = require('http');
const readline = require('readline');
const { WorkspaceClient } = require('./packages/agent-connector/src');

const BACKEND = process.env.OPENAGENTS_BACKEND || 'http://127.0.0.1:8000';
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

async function loadWorkspace() {
  const result = await httpJson('GET', `${BACKEND}/v1/workspaces`);
  const workspaces = result.data?.data || result.data || [];
  if (!Array.isArray(workspaces) || workspaces.length === 0) {
    throw new Error('no local workspace found. Start it first with node start-local.js');
  }
  const workspace = workspaces[0];
  return {
    id: workspace.workspaceId || workspace.id,
    slug: workspace.slug,
    name: workspace.name,
    token: workspace.token || 'local-dev-token',
  };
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

async function loadRecentMessages(state) {
  const messages = await client.pollMessages(state.workspace.slug, state.channel.name, state.workspace.token, { limit: 20 });
  if (messages.length > 0) {
    console.log('');
    console.log(`Channel: ${state.channel.name}`);
    for (const message of messages) {
      console.log(formatMessage(message));
    }
    state.cursor = messages[messages.length - 1].messageId || null;
  }
}

async function showAgents(state) {
  const agents = await client.getAgents(state.workspace.slug, state.workspace.token);
  console.log('');
  console.log('Agents');
  for (const agent of agents) {
    console.log(`- ${agent.agentName} (${agent.role}) ${agent.status}`);
  }
}

async function showChannels(state) {
  const info = await discover(state.workspace);
  const channels = info.channels || [];
  console.log('');
  console.log('Channels');
  channels.forEach((channel, index) => {
    const name = String(channel.address || '').replace('channel/', '');
    const marker = name === state.channel.name ? '*' : ' ';
    console.log(`${marker} ${index + 1}. ${name} - ${channel.title || name}`);
  });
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
    console.log(`Unknown channel: ${value}`);
    return;
  }

  state.channel = {
    name: String(selected.address || '').replace('channel/', ''),
    title: selected.title || String(selected.address || '').replace('channel/', ''),
  };
  state.cursor = null;
  await loadRecentMessages(state);
}

async function createChannel(state, title) {
  const cleanTitle = title.trim();
  if (!cleanTitle) {
    console.log('Usage: /new <title>');
    return;
  }
  const name = `${slugify(cleanTitle).slice(0, 32) || 'session'}-${Date.now().toString().slice(-4)}`;
  const created = await client.createSession(state.workspace.slug, state.workspace.token, {
    name,
    title: cleanTitle,
    participants: ['reasoner', 'reviewer', 'coder'],
    createdBy: 'human:operator',
  });
  const result = created.data || created;
  state.channel = {
    name: result.name || name,
    title: result.title || cleanTitle,
  };
  state.cursor = null;
  console.log(`Created channel ${state.channel.name}`);
  await loadRecentMessages(state);
}

function printHelp() {
  console.log('');
  console.log('Commands');
  console.log('/help                Show this help');
  console.log('/agents              List online agents');
  console.log('/channels            List channels');
  console.log('/switch <channel>    Switch by channel name or number');
  console.log('/new <title>         Create a new channel');
  console.log('/quit                Exit');
  console.log('');
  console.log('Use @reasoner, @reviewer, or @coder to target a specialist.');
}

async function main() {
  const workspace = await loadWorkspace();
  const info = await discover(workspace);
  const channels = info.channels || [];

  if (channels.length === 0) {
    throw new Error('no channel found in local workspace');
  }

  const state = {
    workspace,
    channel: {
      name: String(channels[0].address || '').replace('channel/', ''),
      title: channels[0].title || String(channels[0].address || '').replace('channel/', ''),
    },
    cursor: null,
  };

  console.log('');
  console.log(`OpenAgents terminal chat`);
  console.log(`Workspace: ${workspace.slug}`);
  console.log(`Current channel: ${state.channel.name}`);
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
    if (polling) return;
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

    if (input === '/channels') {
      await showChannels(state);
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

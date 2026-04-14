#!/usr/bin/env node
/**
 * NativeAgents - terminal-first local startup.
 *
 * Starts:
 * - Ollama (if needed)
 * - the local coordination backend
 * - three local specialist agents connected to one local workspace
 *
 * Keep this process running. Open a second terminal and run:
 *   node chat-local.js
 */

'use strict';

const { spawn, execSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = __dirname;
const BACKEND_DIR = path.join(ROOT, 'workspace', 'backend');
const LEGACY_CONFIG_DIR = path.join(ROOT, '.openagents');
const CONFIG_DIR = path.join(ROOT, '.nativeagents');
const CONNECTOR_BIN = path.join(ROOT, 'packages', 'agent-connector', 'bin', 'agent-connector.js');
const BACKEND_PORT = process.env.BACKEND_PORT || 8000;
const BACKEND = `http://127.0.0.1:${BACKEND_PORT}`;
const OLLAMA_BASE = process.env.LOCAL_LLM_BASE_URL || 'http://127.0.0.1:11434/v1';
const IS_WIN = process.platform === 'win32';

const VENV_DIR = path.join(BACKEND_DIR, '.venv');
const VENV_PYTHON = IS_WIN
  ? path.join(VENV_DIR, 'Scripts', 'python.exe')
  : path.join(VENV_DIR, 'bin', 'python');
const VENV_UVICORN = IS_WIN
  ? path.join(VENV_DIR, 'Scripts', 'uvicorn.exe')
  : path.join(VENV_DIR, 'bin', 'uvicorn');

const AGENTS = [
  {
    name: 'reasoner',
    type: 'local-logic',
    role: 'reasoning',
    model: process.env.LOCAL_REASONER_MODEL || 'llama3.2:1b',
  },
  {
    name: 'reviewer',
    type: 'local-review',
    role: 'review',
    model: process.env.LOCAL_REVIEW_MODEL || 'gemma3:1b',
  },
  {
    name: 'coder',
    type: 'local-code',
    role: 'coding',
    model: process.env.LOCAL_CODER_MODEL || 'qwen2.5-coder:1.5b',
  },
];

const children = [];

function log(tag, message) {
  const ts = new Date().toLocaleTimeString();
  console.log(`[${ts}] [${tag}] ${message}`);
}

function ensureConfigDir() {
  if (!fs.existsSync(CONFIG_DIR) && fs.existsSync(LEGACY_CONFIG_DIR)) {
    fs.cpSync(LEGACY_CONFIG_DIR, CONFIG_DIR, { recursive: true });
    log('config', `migrated legacy config to ${CONFIG_DIR}`);
  }
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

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

function waitForUrl(url, label, maxWaitMs = 90000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      httpJson('GET', url)
        .then((result) => {
          if (result.status < 500) {
            log(label, 'ready');
            resolve();
          } else {
            retry();
          }
        })
        .catch(retry);
    };
    const retry = () => {
      if (Date.now() - start > maxWaitMs) {
        reject(new Error(`${label} did not start within ${maxWaitMs / 1000}s`));
      } else {
        setTimeout(check, 2000);
      }
    };
    check();
  });
}

function spawnProcess(tag, cmd, args, cwd, env = {}) {
  const mergedEnv = { ...process.env, ...env };
  let proc;

  if (IS_WIN) {
    if (cmd.endsWith('.exe') && fs.existsSync(cmd)) {
      proc = spawn(cmd, args, {
        cwd,
        env: mergedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } else {
      proc = spawn('cmd', ['/c', cmd, ...args], {
        cwd,
        env: mergedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    }
  } else {
    proc = spawn(cmd, args, {
      cwd,
      env: mergedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  proc.stdout.on('data', (data) => {
    for (const line of data.toString().split('\n').filter(Boolean)) {
      log(tag, line.trimEnd());
    }
  });
  proc.stderr.on('data', (data) => {
    for (const line of data.toString().split('\n').filter(Boolean)) {
      log(tag, line.trimEnd());
    }
  });
  proc.on('error', (err) => log(tag, `process error: ${err.message}`));
  proc.on('exit', (code) => {
    if (code !== 0 && code !== null && !shuttingDown) {
      log(tag, `exited with code ${code}`);
    }
  });

  children.push(proc);
  return proc;
}

async function ensureOllama() {
  log('ollama', 'checking local model server');
  let models = [];
  try {
    const result = await httpJson('GET', OLLAMA_BASE.replace('/v1', '') + '/api/tags');
    models = (result.data?.models || []).map((model) => model.name);
    log('ollama', `running with models: ${models.join(', ') || '(none)'}`);
  } catch {
    log('ollama', 'not running, starting ollama serve');
    spawnProcess('ollama', 'ollama', ['serve'], ROOT);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    try {
      const result = await httpJson('GET', OLLAMA_BASE.replace('/v1', '') + '/api/tags');
      models = (result.data?.models || []).map((model) => model.name);
      log('ollama', 'started successfully');
    } catch {
      throw new Error('could not reach Ollama. Install it from https://ollama.com and retry.');
    }
  }

  for (const agent of AGENTS) {
    const exists = models.some((name) => name === agent.model || name.startsWith(agent.model.split(':')[0]));
    if (exists) {
      log('ollama', `${agent.model} already available`);
      continue;
    }
    log('ollama', `pulling ${agent.model}`);
    await new Promise((resolve, reject) => {
      const proc = spawn(IS_WIN ? 'ollama.exe' : 'ollama', ['pull', agent.model], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      proc.stdout.on('data', (data) => {
        const text = data.toString().trim();
        if (text) log('ollama', text);
      });
      proc.stderr.on('data', (data) => {
        const text = data.toString().trim();
        if (text) log('ollama', text);
      });
      proc.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`failed to pull ${agent.model}`));
      });
      proc.on('error', reject);
    });
  }
}

async function ensureBackend() {
  if (!fs.existsSync(VENV_PYTHON)) {
    throw new Error(
      `Python virtualenv not found at ${VENV_DIR}. Create it with:\n` +
      `cd workspace/backend && python -m venv .venv && .venv\\Scripts\\pip install -r requirements.txt`,
    );
  }

  log('backend', `starting local coordination backend on ${BACKEND}`);
  if (fs.existsSync(VENV_UVICORN)) {
    spawnProcess('backend', VENV_UVICORN, ['app.main:app', '--host', '0.0.0.0', '--port', String(BACKEND_PORT)], BACKEND_DIR, {
      CORS_ORIGINS: '*',
    });
  } else {
    spawnProcess('backend', VENV_PYTHON, ['-m', 'uvicorn', 'app.main:app', '--host', '0.0.0.0', '--port', String(BACKEND_PORT)], BACKEND_DIR, {
      CORS_ORIGINS: '*',
    });
  }

  await waitForUrl(`${BACKEND}/health`, 'backend');
}

async function ensureWorkspace() {
  const response = await httpJson('GET', `${BACKEND}/v1/workspaces`);
  const workspaces = response.data?.data || response.data || [];
  if (Array.isArray(workspaces) && workspaces.length > 0) {
    const workspace = workspaces[0];
    return {
      id: workspace.workspaceId || workspace.id,
      slug: workspace.slug,
      name: workspace.name,
      token: workspace.token || 'local-dev-token',
    };
  }

  const created = await httpJson('POST', `${BACKEND}/v1/workspaces`, {
    name: 'NativeAgents Local',
    agent_name: 'reasoner',
    agent_type: 'local-logic',
  });
  const result = created.data?.data || created.data;
  return {
    id: result.workspaceId,
    slug: result.slug,
    name: result.name,
    token: result.token,
  };
}

async function configureAgents(workspace) {
  const { AgentConnector } = require('./packages/agent-connector/src');
  ensureConfigDir();
  const connector = new AgentConnector({ configDir: CONFIG_DIR, workspaceEndpoint: BACKEND });

  const pid = connector.getDaemonPid();
  if (pid) {
    log('daemon', `stopping existing daemon with PID ${pid}`);
    connector.stopDaemon();
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  connector.config.addNetwork({
    id: workspace.id,
    slug: workspace.slug,
    name: workspace.name,
    endpoint: BACKEND,
    token: workspace.token,
  });

  const existing = new Map(connector.listAgents().map((agent) => [agent.name, agent]));

  for (const agent of AGENTS) {
    const env = {
      LOCAL_LLM_BASE_URL: OLLAMA_BASE,
      LOCAL_AGENT_MODEL: agent.model,
      LOCAL_LLM_MAX_TOKENS: '180',
      LOCAL_LLM_TEMPERATURE: '0.15',
    };
    connector.saveAgentEnv(agent.type, env);

    if (!existing.has(agent.name)) {
      connector.addAgent({
        name: agent.name,
        type: agent.type,
        role: agent.role,
        path: ROOT,
      });
    }

    connector.config.updateAgent(agent.name, {
      type: agent.type,
      role: agent.role,
      path: ROOT,
      network: workspace.slug,
    });
  }

  log('daemon', 'starting local specialist agents');
  spawnProcess('daemon', process.execPath, [CONNECTOR_BIN, 'up', '--foreground', '--config', CONFIG_DIR], ROOT, {
    NATIVEAGENTS_ENDPOINT: BACKEND,
  });

  return connector;
}

async function waitForAgents(workspace, maxWaitMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      const response = await httpJson(
        'GET',
        `${BACKEND}/v1/discover?network=${encodeURIComponent(workspace.slug)}`,
        null,
        { 'X-Workspace-Token': workspace.token },
      );
      const agents = response.data?.data?.agents || response.data?.agents || [];
      const online = agents.filter((agent) => agent.status === 'online');
      if (online.length >= AGENTS.length) {
        return agents;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return [];
}

let shuttingDown = false;

async function main() {
  console.log('');
  console.log('NativeAgents');
  console.log('Terminal-first local multi-agent collaboration');
  console.log('');

  await ensureOllama();
  await ensureBackend();
  const workspace = await ensureWorkspace();
  await configureAgents(workspace);
  const agents = await waitForAgents(workspace);

  console.log('');
  console.log('NativeAgents is running.');
  console.log('');
  console.log(`Backend:   ${BACKEND}`);
  console.log(`Workspace: ${workspace.slug}`);
  console.log(`Config:    ${CONFIG_DIR}`);
  console.log(`Agents:    ${AGENTS.map((agent) => `${agent.name}:${agent.model}`).join(', ')}`);
  if (agents.length) {
    console.log(`Online:    ${agents.map((agent) => `${agent.address.replace('nativeagents:', '')}:${agent.status}`).join(', ')}`);
  }
  console.log('');
  console.log('Next step:');
  console.log('  node chat-local.js');
  console.log('');
  console.log('Keep this terminal open. Press Ctrl+C to stop the backend and agent daemon.');
  console.log('');
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nShutting down NativeAgents...');
  for (const child of children) {
    try {
      if (IS_WIN) {
        try {
          execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
        } catch {}
      } else {
        child.kill('SIGTERM');
      }
    } catch {}
  }
  setTimeout(() => process.exit(0), 1500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((error) => {
  console.error(`Startup failed: ${error.message}`);
  shutdown();
  process.exitCode = 1;
});

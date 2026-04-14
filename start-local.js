#!/usr/bin/env node
/**
 * NativeAgents — One-Command Local Startup
 *
 * Starts EVERYTHING: Ollama (+ auto-pulls models), backend, frontend, agents.
 * Just run:   node start-local.js
 */

'use strict';

const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');

const ROOT = __dirname;
const BACKEND_DIR = path.join(ROOT, 'workspace', 'backend');
const FRONTEND_DIR = path.join(ROOT, 'workspace', 'frontend');

const BACKEND_PORT = process.env.BACKEND_PORT || 8000;
const FRONTEND_PORT = process.env.FRONTEND_PORT || 3001;
const BACKEND = `http://127.0.0.1:${BACKEND_PORT}`;
const OLLAMA_BASE = process.env.LOCAL_LLM_BASE_URL || 'http://127.0.0.1:11434/v1';
const IS_WIN = process.platform === 'win32';

// Python / uvicorn from venv
const VENV_DIR = path.join(BACKEND_DIR, '.venv');
const VENV_PYTHON = IS_WIN
  ? path.join(VENV_DIR, 'Scripts', 'python.exe')
  : path.join(VENV_DIR, 'bin', 'python');
const VENV_UVICORN = IS_WIN
  ? path.join(VENV_DIR, 'Scripts', 'uvicorn.exe')
  : path.join(VENV_DIR, 'bin', 'uvicorn');

// Required models for each agent
const REQUIRED_MODELS = [
  { name: 'llama3.2:1b', agent: 'local-reasoner' },
  { name: 'gemma3:1b', agent: 'local-thinker' },
  { name: 'qwen2.5-coder:1.5b', agent: 'local-coder' },
];

const children = [];

// ── Helpers ──────────────────────────────────────────────────────────────

function log(tag, msg) {
  const ts = new Date().toLocaleTimeString();
  console.log(`[${ts}] [${tag}] ${msg}`);
}

function httpJson(method, url, body) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
      timeout: 10000,
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, data }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (payload) req.write(payload);
    req.end();
  });
}

function waitForUrl(url, label, maxWaitMs = 90000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      httpJson('GET', url)
        .then((r) => {
          if (r.status < 500) { log(label, 'Ready!'); resolve(); }
          else retry();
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
    // If cmd is an absolute path to an .exe, run directly (no cmd /c)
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

  proc.stdout.on('data', (d) => {
    for (const line of d.toString().split('\n').filter(Boolean)) {
      log(tag, line.trimEnd());
    }
  });
  proc.stderr.on('data', (d) => {
    for (const line of d.toString().split('\n').filter(Boolean)) {
      log(tag, line.trimEnd());
    }
  });
  proc.on('error', (e) => log(tag, `Process error: ${e.message}`));
  proc.on('exit', (code) => {
    if (code !== 0 && code !== null) log(tag, `Exited with code ${code}`);
  });

  children.push(proc);
  return proc;
}

async function pullOllamaModel(modelName) {
  return new Promise((resolve) => {
    log('ollama', `Pulling ${modelName}... (this may take a few minutes)`);
    const proc = spawn(IS_WIN ? 'ollama.exe' : 'ollama', ['pull', modelName], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    proc.stdout.on('data', (d) => {
      const line = d.toString().trim();
      if (line) log('ollama', `  ${modelName}: ${line}`);
    });
    proc.stderr.on('data', (d) => {
      const line = d.toString().trim();
      if (line) log('ollama', `  ${modelName}: ${line}`);
    });
    proc.on('exit', (code) => {
      if (code === 0) log('ollama', `  ${modelName}: Done!`);
      else log('ollama', `  ${modelName}: Pull failed (code ${code})`);
      resolve(code === 0);
    });
    proc.on('error', () => {
      log('ollama', `  ${modelName}: Pull error`);
      resolve(false);
    });
  });
}

// ── Main ─────────────────────────────────────────────────────────────────

async function main() {
  console.log('');
  console.log('  ╔══════════════════════════════════════╗');
  console.log('  ║   NativeAgents — Local Startup       ║');
  console.log('  ╚══════════════════════════════════════╝');
  console.log('');

  // ── 1. Ollama: start if needed, pull missing models ──
  log('ollama', 'Checking Ollama...');
  let ollamaModels = [];
  try {
    const ollamaHealth = await httpJson('GET', OLLAMA_BASE.replace('/v1', '') + '/api/tags');
    ollamaModels = (ollamaHealth.data?.models || []).map((m) => m.name);
    log('ollama', `Running. Models: ${ollamaModels.join(', ') || '(none)'}`);
  } catch {
    log('ollama', 'Not running — starting ollama serve...');
    spawnProcess('ollama', 'ollama', ['serve'], ROOT);
    await new Promise((r) => setTimeout(r, 4000));
    try {
      const h = await httpJson('GET', OLLAMA_BASE.replace('/v1', '') + '/api/tags');
      ollamaModels = (h.data?.models || []).map((m) => m.name);
      log('ollama', 'Started successfully.');
    } catch {
      log('ollama', 'ERROR: Could not start Ollama. Install from https://ollama.com');
    }
  }

  // Auto-pull missing models
  for (const req of REQUIRED_MODELS) {
    const found = ollamaModels.some((m) => m === req.name || m.startsWith(req.name.split(':')[0]));
    if (!found) {
      await pullOllamaModel(req.name);
    } else {
      log('ollama', `  ${req.name}: already available`);
    }
  }

  // ── 2. Check venv exists ──
  if (!fs.existsSync(VENV_PYTHON)) {
    log('backend', `ERROR: Python venv not found at ${VENV_DIR}`);
    log('backend', 'Create it with:');
    log('backend', `  cd workspace/backend && python -m venv .venv && .venv\\Scripts\\pip install -r requirements.txt`);
    process.exit(1);
  }

  // ── 3. Start Backend using venv uvicorn ──
  log('backend', 'Starting backend on port ' + BACKEND_PORT + '...');

  if (fs.existsSync(VENV_UVICORN)) {
    // Use uvicorn.exe directly from venv
    spawnProcess('backend', VENV_UVICORN, [
      'app.main:app', '--host', '0.0.0.0', '--port', String(BACKEND_PORT),
    ], BACKEND_DIR, { CORS_ORIGINS: '*' });
  } else {
    // Fallback: use venv python -m uvicorn
    spawnProcess('backend', VENV_PYTHON, [
      '-m', 'uvicorn', 'app.main:app', '--host', '0.0.0.0', '--port', String(BACKEND_PORT),
    ], BACKEND_DIR, { CORS_ORIGINS: '*' });
  }

  log('backend', 'Waiting for backend to be ready...');
  await waitForUrl(`${BACKEND}/health`, 'backend');

  // ── 4. Start Frontend ──
  log('frontend', 'Starting frontend on port ' + FRONTEND_PORT + '...');
  spawnProcess('frontend', 'npx', ['next', 'dev', '-p', String(FRONTEND_PORT)], FRONTEND_DIR);
  // Don't block — frontend takes a while to compile

  // ── 5. Find or create workspace ──
  log('workspace', 'Finding workspace...');
  let workspace;
  try {
    const res = await httpJson('GET', `${BACKEND}/v1/workspaces`);
    const workspaces = res.data?.data || res.data;
    if (Array.isArray(workspaces) && workspaces.length > 0) {
      workspace = workspaces[0];
      log('workspace', `Found: "${workspace.name}" (slug: ${workspace.slug})`);
    }
  } catch {}

  if (!workspace) {
    log('workspace', 'Creating new workspace...');
    const res = await httpJson('POST', `${BACKEND}/v1/workspaces`, {
      name: 'Local Workspace',
      agent_name: 'local-reasoner',
    });
    workspace = res.data?.data || res.data;
    log('workspace', `Created: slug=${workspace.slug}`);
  }

  const wsId = workspace.workspaceId || workspace.slug;
  const wsToken = workspace.token || 'local-dev-token';

  // ── 6. Start agents and auto-connect to workspace ──
  log('agents', 'Starting 3 local agents and connecting to workspace...');

  const { createAdapter } = require('./packages/agent-connector/src/adapters');

  const agentConfigs = [
    { name: 'local-reasoner', type: 'local-reasoner', model: 'llama3.2:1b', modelEnvVar: 'LOCAL_REASONER_MODEL' },
    { name: 'local-thinker', type: 'local-thinker', model: 'gemma3:1b', modelEnvVar: 'LOCAL_THINKER_MODEL' },
    { name: 'local-coder', type: 'local-coder', model: 'qwen2.5-coder:1.5b', modelEnvVar: 'LOCAL_CODER_MODEL' },
  ];

  const adapters = [];

  for (const cfg of agentConfigs) {
    const agentEnv = {
      ...process.env,
      LOCAL_LLM_BASE_URL: OLLAMA_BASE,
      [cfg.modelEnvVar]: cfg.model,
    };

    const adapter = createAdapter(cfg.type, {
      workspaceId: wsId,
      channelName: 'general',
      token: wsToken,
      agentName: cfg.name,
      endpoint: BACKEND,
      agentType: cfg.type,
      agentEnv,
      workingDir: process.cwd(),
    });

    adapters.push({ name: cfg.name, adapter });

    adapter.run().catch((err) => {
      log(cfg.name, `Error: ${err.message}`);
    });

    log('agents', `  ✓ ${cfg.name} → ${cfg.model}`);
  }

  // Give agents a moment to register via POST /v1/join
  await new Promise((r) => setTimeout(r, 3000));

  // ── 7. Verify agents are online ──
  try {
    const disc = await httpJson('GET', `${BACKEND}/v1/discover?network=${wsId}`);
    const agents = disc.data?.agents || disc.data?.data?.agents || [];
    const online = agents.filter((a) => a.status === 'online');
    log('agents', `${online.length}/${agentConfigs.length} agents connected and online`);
    for (const a of agents) {
      const name = (a.address || '').replace('nativeagents:', '');
      log('agents', `  ${name}: ${a.status}`);
    }
  } catch {}

  // ── 8. Done! ──
  const url = `http://localhost:${FRONTEND_PORT}/${workspace.slug}?token=${wsToken}`;
  console.log('');
  console.log('  ╔══════════════════════════════════════════════════════╗');
  console.log('  ║   All systems running!                              ║');
  console.log('  ╠══════════════════════════════════════════════════════╣');
  console.log(`  ║   Backend:  http://127.0.0.1:${BACKEND_PORT}                      ║`);
  console.log(`  ║   Frontend: http://localhost:${FRONTEND_PORT}                      ║`);
  console.log('  ║   Agents:   reasoner, thinker, coder (auto-connected) ║');
  console.log('  ╠══════════════════════════════════════════════════════╣');
  console.log('  ║   Open in browser:                                  ║');
  console.log(`  ║   ${url}`);
  console.log('  ╚══════════════════════════════════════════════════════╝');
  console.log('');
  console.log('  Press Ctrl+C to stop everything.\n');

  // ── Graceful shutdown ──
  const shutdown = () => {
    console.log('\n  Shutting down...');
    for (const { name, adapter } of adapters) {
      log(name, 'Stopping agent...');
      adapter.stop();
    }
    for (const child of children) {
      try {
        if (IS_WIN) {
          // On Windows, kill the process tree
          try { execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' }); } catch {}
        } else {
          child.kill('SIGTERM');
        }
      } catch {}
    }
    setTimeout(() => process.exit(0), 3000);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error('Startup failed:', e.message);
  console.error(e.stack);
  for (const child of children) {
    try { child.kill(); } catch {}
  }
  process.exit(1);
});

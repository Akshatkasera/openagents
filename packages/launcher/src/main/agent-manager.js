/**
 * Agent manager for the NativeAgents Launcher.
 *
 * Thin adapter over @nativeagents-org/agent-launcher — provides the same
 * IPC-facing API as the old Python-based agent-manager, but all operations
 * are now pure Node.js (no Python subprocess calls).
 */

const path = require('path');
const fs = require('fs');
const os = require('os');

const CONFIG_DIR = path.join(os.homedir(), '.nativeagents');
// All platforms use --prefix, so node_modules/ is always the location
const GLOBAL_CORE = path.join(CONFIG_DIR, 'nodejs', 'node_modules', '@nativeagents-org', 'agent-launcher');
const LOCAL_CORE = path.resolve(__dirname, '..', '..', '..', 'agent-connector');
const LOCAL_AGENT_TYPES = new Set(['local-logic', 'local-review', 'local-code']);
const DEFAULT_WORKSPACE_ENDPOINT = process.env.NATIVEAGENTS_ENDPOINT || 'http://127.0.0.1:8000';
const DEFAULT_LOCAL_MODELS = {
  'local-logic': 'llama3.2:1b',
  'local-review': 'gemma3:1b',
  'local-code': 'qwen2.5-coder:1.5b',
};

function slugifyAgentNamePart(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

function buildAutoAgentName(type, model) {
  return slugifyAgentNamePart(model || DEFAULT_LOCAL_MODELS[type] || type || 'agent').slice(0, 48) || 'agent';
}

function buildUniqueAgentName(baseName, existingNames = []) {
  const base = (slugifyAgentNamePart(baseName) || 'agent').slice(0, 48);
  const taken = new Set((existingNames || []).map((name) => String(name || '').toLowerCase()).filter(Boolean));
  if (!taken.has(base.toLowerCase())) return base;
  for (let index = 2; index < 1000; index += 1) {
    const suffix = `-${index}`;
    const candidate = `${base.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base.slice(0, 43)}-${Math.random().toString(36).slice(2, 6)}`;
}

function resolveCoreDir() {
  if (fs.existsSync(path.join(LOCAL_CORE, 'package.json'))) {
    return LOCAL_CORE;
  }
  if (fs.existsSync(path.join(GLOBAL_CORE, 'package.json'))) {
    return GLOBAL_CORE;
  }
  return null;
}

// Load core library from global install (not bundled asar)
function loadCore() {
  if (fs.existsSync(path.join(LOCAL_CORE, 'package.json'))) {
    try { return require(LOCAL_CORE); } catch {}
  }
  if (fs.existsSync(path.join(GLOBAL_CORE, 'package.json'))) {
    try { return require(GLOBAL_CORE); } catch {}
  }
  // Fallback to bundled (for dev mode or if global not yet installed)
  try { return require('@nativeagents-org/agent-launcher'); } catch {}
  return null;
}

let core = loadCore();

function _modelEnvKeyForType(type) {
  const keys = {
    'local-logic': 'LOCAL_AGENT_MODEL',
    'local-review': 'LOCAL_AGENT_MODEL',
    'local-code': 'LOCAL_AGENT_MODEL',
  };
  return keys[type] || 'LLM_MODEL';
}

class AgentManager {
  constructor(store) {
    this._store = store;
    if (!core) core = loadCore();
    if (core) {
      this._connector = new core.AgentConnector({
        configDir: CONFIG_DIR,
        workspaceEndpoint: DEFAULT_WORKSPACE_ENDPOINT,
      });
    } else {
      // Core not available yet — will be initialized after install
      this._connector = null;
    }
  }

  /** Reload core library after install/update */
  reloadCore() {
    // Clear require cache for global path
    const cacheKeys = Object.keys(require.cache).filter((k) =>
      k.includes('agent-launcher') || k.includes('agent-connector')
    );
    for (const k of cacheKeys) delete require.cache[k];
    core = loadCore();
    if (core) {
      this._connector = new core.AgentConnector({
        configDir: CONFIG_DIR,
        workspaceEndpoint: DEFAULT_WORKSPACE_ENDPOINT,
      });
    }
    return !!core;
  }

  get coreVersion() {
    try {
      const coreDir = resolveCoreDir();
      const pkg = coreDir ? path.join(coreDir, 'package.json') : null;
      if (pkg && fs.existsSync(pkg)) return JSON.parse(fs.readFileSync(pkg, 'utf-8')).version;
    } catch {}
    // Fallback to bundled
    try { return require('@nativeagents-org/agent-launcher/package.json').version; } catch {}
    return null;
  }

  _ensureConnector() {
    if (!this._connector) {
      if (!this.reloadCore()) {
        throw new Error('Core library not installed. Install an agent first via the Install tab.');
      }
    }
  }

  // ------------------------------------------------------------------
  // Agent listing (merges config + status + env)
  // ------------------------------------------------------------------

  getAgents() {
    if (!this._connector) return [];
    const agents = this._connector.listAgents().filter((a) => LOCAL_AGENT_TYPES.has(a.type));
    const status = this.getAllStatus();

    return agents.map((a) => ({
      ...a,
      state: status[a.name]?.state || 'stopped',
      restarts: status[a.name]?.restarts || 0,
      lastError: status[a.name]?.last_error || null,
    }));
  }

  // ------------------------------------------------------------------
  // Agent CRUD
  // ------------------------------------------------------------------

  async addAgent(agentConfig) {
    const type = agentConfig.type || 'local-logic';
    const existingNames = this._connector.listAgents().map((agent) => agent.name);
    const inferredModel = (agentConfig.env || {})[_modelEnvKeyForType(type)] || DEFAULT_LOCAL_MODELS[type] || '';
    const name = agentConfig.name || buildUniqueAgentName(buildAutoAgentName(type, inferredModel), existingNames);

    this._connector.addAgent({ name, type, role: 'worker', path: agentConfig.path, env: agentConfig.env || {} });

    return { success: true, agent: { ...agentConfig, name } };
  }

  async removeAgent(name) {
    try { await this.stopAgent(name); } catch {}
    this._connector.removeAgent(name);
    return { success: true };
  }

  async updateAgent(name, updates) {
    if (updates.env) {
      const agents = this._connector.listAgents();
      const agent = agents.find((a) => a.name === name);
      const type = agent ? agent.type : 'local-logic';
      this._connector.saveAgentEnv(type, updates.env);
    }
    return { success: true };
  }

  // ------------------------------------------------------------------
  // Agent catalog & env config
  // ------------------------------------------------------------------

  async getCatalog() {
    let catalog;
    try {
      catalog = await this._connector.getCatalog();
    } catch {
      catalog = this._connector.registry.getCatalogSync().map((e) => {
        const info = this._connector.installer.getInstallInfo(e.name);
        return { ...e, installed: info.installed, managed: info.managed, location: info.location };
      });
    }
    // Ensure bundled fields (check_ready, env_config, launch) are always present
    const bundled = this._connector.registry._loadBundled();
    for (const entry of catalog) {
      const b = bundled.find(x => x.name === entry.name);
      if (b) {
        if (!entry.check_ready && b.check_ready) entry.check_ready = b.check_ready;
        if ((!entry.env_config || !entry.env_config.length) && b.env_config?.length) entry.env_config = b.env_config;
        if (!entry.install && b.install) entry.install = b.install;
        if (!entry.launch && b.launch) entry.launch = b.launch;
      }
    }
    return catalog.filter((entry) => LOCAL_AGENT_TYPES.has(entry.name));
  }

  async getEnvFields(agentType) {
    return this._connector.getEnvFields(agentType);
  }

  getAgentEnv(agentType) {
    return this._connector.getAgentEnv(agentType);
  }

  saveAgentEnv(agentType, env) {
    this._connector.saveAgentEnv(agentType, env);

    // Configure agent-specific native auth (e.g., OpenClaw's auth-profiles.json)
    try {
      if (agentType === 'openclaw') {
        const OpenClawAdapter = require('@nativeagents-org/agent-launcher/src/adapters/openclaw');
        OpenClawAdapter.configureNativeAuth(env);
      }
    } catch {}

    this.signalReload();
    return { success: true };
  }

  async testLLM(env) {
    return this._connector.testLLM(env);
  }

  signalReload() {
    const pid = this._connector.getDaemonPid();
    if (!pid) return;

    if (process.platform === 'win32') {
      this._connector.sendDaemonCommand('reload');
    } else {
      try { process.kill(pid, 'SIGHUP'); } catch {}
    }
  }

  // ------------------------------------------------------------------
  // Workspace
  // ------------------------------------------------------------------

  getNetworks() {
    return this._connector.listWorkspaces();
  }

  async createWorkspace(name) {
    return this._connector.createWorkspace({ name: name || 'My Workspace' });
  }

  async createSession(workspaceRef, { title, participants, masterAgent, createdBy, resumeFrom, name } = {}) {
    const workspaces = this._connector.listWorkspaces();
    const ws = workspaces.find((w) => w.slug === workspaceRef || w.id === workspaceRef);
    if (!ws) throw new Error(`Workspace '${workspaceRef}' not found`);
    if (!ws.token) throw new Error(`Workspace '${workspaceRef}' has no saved token`);

    return this._connector.workspace.createSession(ws.id, ws.token, {
      name,
      title,
      participants,
      masterAgent,
      createdBy,
      resumeFrom,
    });
  }

  async connectWorkspace(agentName, tokenOrSlug) {
    // Resolve the token to get workspace info (slug, name, id)
    try {
      const info = await this._connector.resolveToken(tokenOrSlug);
      const slug = info.slug || info.workspace_id;
      const wsName = info.name || slug;

      // Save network to config
      this._connector.config.addNetwork({
        id: info.workspace_id,
        slug,
        name: wsName,
        endpoint: info.endpoint || this._connector.workspace?.endpoint,
        token: tokenOrSlug,
      });

      // Connect agent to the resolved slug
      this._connector.connectWorkspace(agentName, slug);
    } catch {
      // Fallback: treat as slug directly
      this._connector.connectWorkspace(agentName, tokenOrSlug);
    }
    this.signalReload();
    return { success: true };
  }

  async disconnectWorkspace(agentName) {
    this._connector.disconnectWorkspace(agentName);
    this.signalReload();
    return { success: true };
  }

  // ------------------------------------------------------------------
  // Agent type install / uninstall
  // ------------------------------------------------------------------

  async checkAgentType(agentType) {
    const installed = this._connector.isInstalled(agentType);
    const binary = installed ? this._connector.installer.which(agentType) : null;
    return { installed, binary: binary || null };
  }

  async installAgentType(agentType) {
    return this._connector.install(agentType);
  }

  async installAgentTypeStreaming(agentType, onData) {
    const result = await this._connector.installer.installStreaming(agentType, onData);
    this._connector.clearCatalogCache();
    return result;
  }

  async provisionLocalAgent(opts, onData) {
    const {
      type,
      name,
      model,
      baseUrl,
      workspaceRef,
      lowMemoryMode,
      path: workingDir,
    } = opts;

    if (!type) throw new Error('Agent type is required');

    const env = {};
    const normalizedBaseUrl = (baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/$/, '');
    env.LOCAL_LLM_BASE_URL = normalizedBaseUrl;
    if (model) env[_modelEnvKeyForType(type)] = model;
    const existingNames = this._connector.listAgents().map((agent) => agent.name);
    const resolvedName = name || buildUniqueAgentName(buildAutoAgentName(type, model || DEFAULT_LOCAL_MODELS[type] || ''), existingNames);
    if (lowMemoryMode) {
      env.LOCAL_LLM_MAX_TOKENS = '140';
      env.LOCAL_LLM_TEMPERATURE = '0.15';
    }

    if (onData) onData(`Provisioning ${resolvedName} (${type})\n`);
    await this.installAgentTypeStreaming(type, onData);

    if (model) {
      await this._pullLocalModel(normalizedBaseUrl, model, onData);
    }
    if (lowMemoryMode && onData) {
      onData(`Enabled low-memory mode for '${resolvedName}' (shorter replies, lighter local load)\n`);
    }

    if (onData) onData(`Creating agent '${resolvedName}'\n`);
    await this.addAgent({ name: resolvedName, type, path: workingDir, env });

    if (workspaceRef) {
      if (onData) onData(`Connecting '${resolvedName}' to workspace '${workspaceRef}'\n`);
      await this.connectWorkspace(resolvedName, workspaceRef);
    }

    this.signalReload();
    return { success: true, name: resolvedName, type, workspaceRef: workspaceRef || null };
  }

  async listLocalModels({ baseUrl } = {}) {
    const normalizedBaseUrl = (baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/$/, '');
    const parsed = new URL(normalizedBaseUrl);
    const root = `${parsed.protocol}//${parsed.host}`;
    const transport = parsed.protocol === 'https:' ? require('https') : require('http');

    const payload = await new Promise((resolve, reject) => {
      const req = transport.request(`${root}/api/tags`, {
        method: 'GET',
        timeout: 120000,
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 400) {
            reject(new Error(`Failed to list local models: HTTP ${res.statusCode} ${data.slice(0, 200)}`));
            return;
          }
          try {
            resolve(JSON.parse(data || '{}'));
          } catch (e) {
            reject(new Error(`Invalid model list response: ${e.message}`));
          }
        });
      });

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Timed out listing local models'));
      });
      req.end();
    });

    return ((payload && payload.models) || []).map((model) => ({
      name: model.name,
      size: model.size || 0,
      digest: model.digest || model.model || null,
      modifiedAt: model.modified_at || model.modifiedAt || null,
    }));
  }

  async installLocalModel({ model, baseUrl }, onData) {
    if (!model) throw new Error('Model name is required');
    const normalizedBaseUrl = (baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/$/, '');
    await this._pullLocalModel(normalizedBaseUrl, model, onData);
    return { success: true, model, baseUrl: normalizedBaseUrl };
  }

  async deleteLocalModel({ model, baseUrl }, onData) {
    if (!model) throw new Error('Model name is required');

    const normalizedBaseUrl = (baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/$/, '');
    const parsed = new URL(normalizedBaseUrl);
    const root = `${parsed.protocol}//${parsed.host}`;
    const transport = parsed.protocol === 'https:' ? require('https') : require('http');
    const payload = JSON.stringify({ name: model });

    if (onData) onData(`Deleting local model '${model}' from ${root}\n`);

    await new Promise((resolve, reject) => {
      const req = transport.request(`${root}/api/delete`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 120000,
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 400) {
            reject(new Error(`Model delete failed: HTTP ${res.statusCode} ${data.slice(0, 200)}`));
            return;
          }
          if (onData) onData(`Model '${model}' deleted\n`);
          resolve();
        });
      });

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`Timed out deleting model '${model}'`));
      });
      req.write(payload);
      req.end();
    });

    return { success: true, model, baseUrl: normalizedBaseUrl };
  }

  async resetLocalSetup({ baseUrl, removeModels = true, clearConfig = true } = {}, onData) {
    try { await this.stopAll(); } catch {}

    if (removeModels) {
      const models = await this.listLocalModels({ baseUrl });
      if (models.length === 0 && onData) onData('No local models found to remove\n');
      for (const model of models) {
        await this.deleteLocalModel({ model: model.name, baseUrl }, onData);
      }
    }

    if (clearConfig) {
      if (onData) onData(`Clearing NativeAgents state in ${CONFIG_DIR}\n`);
      const removablePaths = [
        path.join(CONFIG_DIR, 'daemon.yaml'),
        path.join(CONFIG_DIR, 'daemon.status.json'),
        path.join(CONFIG_DIR, 'daemon.pid'),
        path.join(CONFIG_DIR, 'daemon.cmd'),
        path.join(CONFIG_DIR, 'daemon.log'),
        path.join(CONFIG_DIR, 'identity.json'),
        path.join(CONFIG_DIR, 'env'),
      ];
      for (const target of removablePaths) {
        try {
          if (fs.existsSync(target)) {
            fs.rmSync(target, { recursive: true, force: true });
            if (onData) onData(`Removed ${target}\n`);
          }
        } catch (error) {
          if (onData) onData(`Could not remove ${target}: ${error.message}\n`);
        }
      }
    }

    return { success: true };
  }

  async uninstallAgentType(agentType) {
    const result = await this._connector.uninstall(agentType);
    this._connector.clearCatalogCache();
    return result;
  }

  async uninstallAgentTypeStreaming(agentType, onData) {
    const result = await this._connector.installer.uninstallStreaming(agentType, onData);
    this._connector.clearCatalogCache();
    return result;
  }

  // ------------------------------------------------------------------
  // Daemon lifecycle
  // ------------------------------------------------------------------

  async startAgent(name) {
    // Ensure daemon is running (long-lived background process)
    await this._ensureDaemon();
    // Send start command — daemon will launch the agent's adapter
    this._connector.sendDaemonCommand(`start:${name}`);
    return { success: true, message: `Start command sent for ${name}` };
  }

  async stopAgent(name) {
    const pid = this._connector.getDaemonPid();
    if (!pid) {
      return { success: true, message: 'Daemon not running' };
    }
    // Send stop command — daemon stops only this agent, keeps running
    this._connector.sendDaemonCommand(`stop:${name}`);
    return { success: true, message: `Stop command sent for ${name}` };
  }

  async startAll() {
    // Ensure daemon is running, then restart all agents
    await this._ensureDaemon();
    this._connector.sendDaemonCommand('reload');
    return { success: true, message: 'Start all command sent' };
  }

  async stopAll() {
    const stopped = this._connector.stopDaemon();
    return { success: stopped, message: stopped ? 'Daemon stopped' : 'Daemon not running' };
  }

  /**
   * Ensure the daemon is running. Start it if not.
   * The daemon is a long-lived process — it stays running and
   * individual agents are started/stopped via commands.
   */
  async _ensureDaemon() {
    const pid = this._connector.getDaemonPid();
    if (pid) {
      // Daemon already running — don't restart (avoids status flicker)
      return;
    }
    // Don't attempt if Node.js isn't installed yet
    const portableNodeDir = path.join(os.homedir(), '.nativeagents', 'nodejs');
    // Check both unified path (symlink) and legacy platform-specific path
    const nodeBin = path.join(portableNodeDir, 'node' + (process.platform === 'win32' ? '.exe' : ''));
    const nodeBinLegacy = path.join(portableNodeDir, 'bin', 'node');
    if (!fs.existsSync(nodeBin) && !fs.existsSync(nodeBinLegacy)) return;

    return this._startDaemon();
  }

  getAllStatus() {
    // Read status file directly — PID validation is unreliable in Electron
    // on Windows (cross-session process.kill, fs.existsSync races).
    // The daemon cleans up its own status file on exit.
    return this._connector.getDaemonStatus();
  }

  getLogs(name, lines = 200) {
    const logLines = this._connector.getLogs(name, lines);
    return { lines: logLines };
  }

  healthCheck(type) {
    return this._connector.healthCheck(type);
  }

  // ------------------------------------------------------------------
  // Internal
  // ------------------------------------------------------------------

  _startDaemon() {
    try { this._connector.stopDaemon(); } catch {}

    const { spawn } = require('child_process');
    const portableNodeDir = path.join(os.homedir(), '.nativeagents', 'nodejs');

    // Build enhanced PATH with portable Node.js and agent binaries
    const nativeagentsDir = path.join(os.homedir(), '.nativeagents');
    const extraDirs = [
      portableNodeDir,                                      // node, npm (unified via symlinks)
      path.join(portableNodeDir, 'bin'),                    // legacy macOS/Linux node, npm
    ];
    // Add per-agent runtime bin dirs (~/.nativeagents/runtimes/<type>/node_modules/.bin)
    const runtimesDir = path.join(nativeagentsDir, 'runtimes');
    try {
      for (const d of fs.readdirSync(runtimesDir, { withFileTypes: true })) {
        if (d.isDirectory()) extraDirs.push(path.join(runtimesDir, d.name, 'node_modules', '.bin'));
      }
    } catch {}
    // Core library bin
    extraDirs.push(path.join(nativeagentsDir, 'core', 'node_modules', '.bin'));
    // Legacy shared bin
    extraDirs.push(path.join(portableNodeDir, 'node_modules', '.bin'));
    if (process.platform === 'win32') {
      extraDirs.push(path.join(process.env.APPDATA || '', 'npm'));
    }
    const enhancedPath = [...extraDirs, process.env.PATH || ''].join(path.delimiter);

    // Find CLI entry point on disk (NOT in asar)
    // All platforms use --prefix ~/.nativeagents/nodejs → node_modules/
    let cliPath = null;
    const cliCandidates = [
      path.join(LOCAL_CORE, 'bin', 'agent-connector.js'),
      path.join(portableNodeDir, 'node_modules', '@nativeagents-org', 'agent-launcher', 'bin', 'agent-connector.js'),
    ];
    for (const c of cliCandidates) {
      try { if (fs.existsSync(c)) { cliPath = c; break; } } catch {}
    }
    if (!cliPath) {
      return { success: false, message: 'agent-launcher CLI not found. Install an agent first via the Install tab.' };
    }

    // Find node binary
    let nodeBin = path.join(portableNodeDir, 'node' + (process.platform === 'win32' ? '.exe' : ''));
    if (!fs.existsSync(nodeBin)) {
      try {
        const { execSync } = require('child_process');
        nodeBin = execSync(process.platform === 'win32' ? 'where node' : 'which node',
          { encoding: 'utf-8', timeout: 5000, env: { ...process.env, PATH: enhancedPath } }).split(/\r?\n/)[0].trim();
      } catch { nodeBin = 'node'; }
    }

    // Spawn daemon as detached background process
    try {
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
      const logFile = path.join(CONFIG_DIR, 'daemon.log');
      const pidFile = path.join(CONFIG_DIR, 'daemon.pid');
      const logFd = fs.openSync(logFile, 'a');

      const proc = spawn(nodeBin, [cliPath, 'up', '--foreground'], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: {
          ...process.env,
          NATIVEAGENTS_ENDPOINT: DEFAULT_WORKSPACE_ENDPOINT,
          PATH: enhancedPath,
        },
        windowsHide: true,
      });
      proc.unref();
      fs.writeFileSync(pidFile, String(proc.pid), 'utf-8');
      fs.closeSync(logFd);

      return { success: true, pid: proc.pid, message: `Daemon started (PID ${proc.pid})` };
    } catch (e) {
      return { success: false, message: `Failed to start daemon: ${e.message}` };
    }
  }

  async _pullLocalModel(baseUrl, model, onData) {
    if (!model) return;

    let parsed;
    try {
      parsed = new URL(baseUrl);
    } catch {
      return;
    }

    const isLikelyOllama = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (!isLikelyOllama) {
      if (onData) onData(`Skipping model pull for non-local endpoint: ${baseUrl}\n`);
      return;
    }

    const root = `${parsed.protocol}//${parsed.host}`;
    const transport = parsed.protocol === 'https:' ? require('https') : require('http');
    const payload = JSON.stringify({ name: model, stream: false });

    if (onData) onData(`Pulling local model '${model}' from ${root}\n`);

    await new Promise((resolve, reject) => {
      const req = transport.request(`${root}/api/pull`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 30 * 60 * 1000,
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 400) {
            reject(new Error(`Model pull failed: HTTP ${res.statusCode} ${data.slice(0, 200)}`));
            return;
          }
          if (onData) onData(`Model '${model}' ready\n`);
          resolve();
        });
      });

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`Timed out pulling model '${model}'`));
      });
      req.write(payload);
      req.end();
    });
  }
}

module.exports = { AgentManager };

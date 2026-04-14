// ---- Tab navigation ----

function switchTab(tabName) {
  document.querySelectorAll('.nav-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-content').forEach((el) => {
    el.classList.toggle('active', el.id === `tab-${tabName}`);
  });

  if (tabName === 'dashboard') refreshDashboard();
  if (tabName === 'agents') refreshAgentList();
  if (tabName === 'install') refreshInstallStatus();
  if (tabName === 'logs') refreshLogs();
  if (tabName === 'settings') { refreshSettingsWorkspaces(); refreshSettingsRuntime(); }
}

document.querySelectorAll('.nav-item').forEach((el) => {
  el.addEventListener('click', () => switchTab(el.dataset.tab));
});

// Auto-refresh active tab every 5 seconds
let _currentTab = 'dashboard';
const _origSwitchTab = switchTab;
switchTab = function(tabName) {
  _currentTab = tabName;
  _origSwitchTab(tabName);
};
setInterval(() => {
  if (_currentTab === 'dashboard') refreshDashboard();
  else if (_currentTab === 'agents') refreshAgentList();
}, 5000);

// Keyboard shortcuts: Ctrl+1..5 for tabs
const tabShortcuts = ['dashboard', 'agents', 'install', 'logs', 'settings'];
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key >= '1' && e.key <= '5') {
    e.preventDefault();
    switchTab(tabShortcuts[parseInt(e.key) - 1]);
  }
});

// ---- Toast notifications ----

function showToast(message, type = 'info') {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    container.style.cssText = 'position:fixed;top:20px;right:20px;z-index:9999;display:flex;flex-direction:column;gap:8px;';
    document.body.appendChild(container);
  }
  const toast = document.createElement('div');
  const colors = { info: 'var(--accent)', success: 'var(--success)', error: 'var(--danger)', warning: 'var(--warning)' };
  toast.style.cssText = `background:var(--bg-card);border:1px solid ${colors[type] || colors.info};border-radius:var(--radius);padding:12px 18px;font-size:13px;color:var(--text-primary);box-shadow:0 4px 12px rgba(0,0,0,0.3);max-width:350px;animation:fadeIn 0.2s;`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => { toast.style.opacity = '0'; setTimeout(() => toast.remove(), 300); }, 4000);
}

// ---- Modal system ----

// ---- Agent icon helper ----

// Core library icons directory (resolved once at startup)
let _coreIconsDir = null;
const LOCAL_AGENT_TYPES = new Set(['local-logic', 'local-review', 'local-code']);
const LOGIN_BASED_TYPES = new Set(['claude', 'copilot', 'gemini', 'amp']);
const DEFAULT_LOCAL_MODEL_BASE_URL = 'http://127.0.0.1:11434/v1';
(async () => {
  try { _coreIconsDir = await window.api.getIconsDir(); } catch {}
})();

function localOnlyCatalog(catalog) {
  return (catalog || []).filter((entry) => LOCAL_AGENT_TYPES.has(entry.name));
}

function modelEnvNameForType(type) {
  return {
    'local-logic': 'LOCAL_AGENT_MODEL',
    'local-review': 'LOCAL_AGENT_MODEL',
    'local-code': 'LOCAL_AGENT_MODEL',
  }[type] || 'LLM_MODEL';
}

function getEntryField(entry, fieldName) {
  return (entry?.env_config || []).find((field) => field.name === fieldName) || null;
}

function getFieldDefault(entry, fieldName, fallback = '') {
  const field = getEntryField(entry, fieldName);
  if (!field || field.default === undefined || field.default === null) return fallback;
  return String(field.default);
}

function getFieldOptions(field) {
  if (!field || !Array.isArray(field.options)) return [];
  return field.options
    .map((option) => {
      if (typeof option === 'string') return { label: option, value: option };
      if (!option || !option.value) return null;
      return { label: option.label || option.value, value: option.value };
    })
    .filter(Boolean);
}

function slugifyAgentNamePart(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

function humanizeAgentType(type) {
  return String(type || 'agent')
    .replace(/^local-/, '')
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ') || 'Agent';
}

function buildAutoAgentName(type, model) {
  const modelSlug = slugifyAgentNamePart(model || 'custom-model');
  return modelSlug.slice(0, 48).replace(/-+$/g, '') || slugifyAgentNamePart(type || 'agent') || 'agent';
}

function buildUniqueAgentName(baseName, existingNames = [], currentName = '') {
  const base = (slugifyAgentNamePart(baseName) || 'agent').slice(0, 48).replace(/-+$/g, '');
  const current = String(currentName || '').toLowerCase();
  const taken = new Set(
    (existingNames || [])
      .map((name) => String(name || '').toLowerCase())
      .filter((name) => name && name !== current)
  );
  if (!taken.has(base.toLowerCase())) return base;

  for (let index = 2; index < 1000; index += 1) {
    const suffix = `-${index}`;
    const candidate = `${base.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }

  return `${base.slice(0, 43)}-${Math.random().toString(36).slice(2, 6)}`;
}

function getCatalogDefaultModel(entry) {
  if (!entry) return '';
  return getFieldDefault(entry, modelEnvNameForType(entry.name), '');
}

function getAgentDisplayType(agent) {
  if (!agent || typeof agent !== 'object') return 'Agent';
  return getAgentModel(agent) || humanizeAgentType(agent.type);
}

function getAgentModel(agent) {
  if (!agent?.env) return '';
  return agent.env.LOCAL_AGENT_MODEL || agent.env.LOCAL_REASONER_MODEL || agent.env.LOCAL_THINKER_MODEL || agent.env.LOCAL_CODER_MODEL || agent.env.LLM_MODEL || '';
}

function getAgentBaseUrl(agent) {
  if (!agent?.env) return 'http://127.0.0.1:11434/v1';
  return agent.env.LOCAL_LLM_BASE_URL || agent.env.LLM_BASE_URL || agent.env.OPENAI_BASE_URL || 'http://127.0.0.1:11434/v1';
}

function getLocalModelBaseUrl() {
  return document.getElementById('local-model-base-url')?.value?.trim() || DEFAULT_LOCAL_MODEL_BASE_URL;
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return 'unknown size';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size.toFixed(size >= 10 || index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatTimestamp(value) {
  if (!value) return 'unknown date';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

function workspaceUrlFromConfig(ws) {
  const slug = (ws && (ws.slug || ws.id)) || '';
  const endpoint = String((ws && ws.endpoint) || '').replace(/\/$/, '');

  if (endpoint && (endpoint.includes('localhost') || endpoint.includes('127.0.0.1'))) {
    return `${endpoint.replace(':8000', ':3001')}/${slug}`;
  }

  return `https://workspace.nativeagents.org/${slug}`;
}

function showModal(html) {
  document.getElementById('modal-content').innerHTML = html;
  document.getElementById('modal-overlay').style.display = 'flex';
}

function closeModal() {
  document.getElementById('modal-overlay').style.display = 'none';
  document.getElementById('modal-content').innerHTML = '';
}

document.getElementById('modal-overlay').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeModal();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeModal();
});

// ---- Agent Icon Helper ----

function agentIcon(type, size = 24) {
  const slug = (type || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  // Try core library icons first (auto-updated), fall back to bundled
  const coreSrc = _coreIconsDir ? `file://${_coreIconsDir}/${slug}.svg` : null;
  const bundledSrc = `icons/${slug}.svg`;
  const defaultSrc = _coreIconsDir ? `file://${_coreIconsDir}/default.svg` : 'icons/default.svg';
  const src = coreSrc || bundledSrc;
  return `<img class="agent-icon" src="${src}" width="${size}" height="${size}" alt="${esc(type)}" onerror="this.onerror=null; this.src='${bundledSrc}'; this.onerror=function(){this.src='${defaultSrc}'};">`;
}

// ---- Dashboard ----

async function refreshDashboard() {
  let agents = [];
  try {
    agents = await window.api.listAgents() || [];
    const cardsEl = document.getElementById('agent-cards');

    if (agents.length === 0) {
      cardsEl.innerHTML = `
        <div class="card empty-state">
          <p>No agents configured yet.</p>
          <button class="btn" data-action="switch-tab" data-action-tab="agents">Add Agent</button>
        </div>`;
    } else {
      cardsEl.innerHTML = agents.map((a) => {
        const isRunning = a.state === 'online' || a.state === 'running' || a.state === 'idle';
        const hasApiKey = !!(a.env && (a.env.LLM_API_KEY || a.env.OPENAI_API_KEY || a.env.ANTHROPIC_API_KEY || a.env.LOCAL_LLM_BASE_URL || a.env.LOCAL_AGENT_MODEL || a.env.LOCAL_REASONER_MODEL || a.env.LOCAL_THINKER_MODEL || a.env.LOCAL_CODER_MODEL));
        const isLoginBased = LOGIN_BASED_TYPES.has(a.type);
        const isConnected = !!a.network;
        const wsLabel = a.network
          ? (a.networkName && a.networkName !== a.network ? `${a.network} (${a.networkName})` : a.network)
          : '';

        // Status indicators
        const configStatus = (hasApiKey || isLoginBased)
          ? '<span class="badge badge-success-sm">LLM configured</span>'
          : '<span class="badge badge-warning-sm">LLM not configured</span>';
        const connectStatus = isConnected
          ? `<span class="badge badge-success-sm">Connected: ${esc(wsLabel)}</span>`
          : '<span class="badge badge-muted-sm">Not connected</span>';

        // Simplified buttons
        let buttons = '';
        if (isRunning) {
          buttons += `<button class="btn btn-sm" data-action="toggle-agent" data-name="${esc(a.name)}" data-state="${esc(a.state)}">Stop</button>`;
          if (isConnected) {
            buttons += `<button class="btn btn-sm btn-primary" data-action="open-ws" data-name="${esc(a.name)}">Open Workspace</button>`;
          }
        } else {
          buttons += `<button class="btn btn-sm btn-primary" data-action="toggle-agent" data-name="${esc(a.name)}" data-state="${esc(a.state)}">Start</button>`;
        }

        return `
        <div class="agent-card">
          <div class="agent-card-header">
            ${agentIcon(a.type)}
            <span class="agent-card-name">${esc(a.name)}</span>
            <span class="agent-card-type">${esc(getAgentDisplayType(a))}</span>
          </div>
          <div class="agent-card-status">
            <span class="status-dot ${statusClass(a.state)}"></span>
            ${esc(displayState(a.state))}
          </div>
          <div class="agent-card-info">
            ${configStatus} ${connectStatus}
          </div>
          ${a.lastError ? `<div class="agent-card-error">${esc(a.lastError)}</div>` : ''}
          <div class="agent-card-actions">${buttons}</div>
        </div>`;
      }).join('');
    }
  } catch (err) {
    console.error('Dashboard refresh error:', err);
  }

  // Update daemon status bar using the same agents data (no extra IPC call)
  updateDaemonStatusFromAgents(agents);

  try {
    const status = await window.api.pythonStatus();
    const banner = document.getElementById('setup-banner');
    const versionEl = document.getElementById('sdk-version');
    // Node.js native — always ready
    banner.style.display = 'none';
    const launcherEl = document.getElementById('launcher-version');
    if (launcherEl && status.launcherVersion) launcherEl.textContent = `Launcher v${status.launcherVersion}`;
    versionEl.textContent = `Core v${status.sdkVersion}`;
  } catch {}
}

function updateDaemonStatusFromAgents(agents) {
  const el = document.getElementById('daemon-status');
  const hasOnline = agents.some((a) => a.state === 'online' || a.state === 'running' || a.state === 'idle' || a.state === 'idle');
  const hasStarting = agents.some((a) => a.state === 'starting' || a.state === 'reconnecting');

  if (hasOnline) {
    el.innerHTML = '<span class="status-dot online"></span><span>Daemon: running</span>';
  } else if (hasStarting) {
    el.innerHTML = '<span class="status-dot starting"></span><span>Daemon: starting</span>';
  } else if (agents.length > 0) {
    el.innerHTML = '<span class="status-dot starting"></span><span>Daemon: stopped</span>';
  } else {
    el.innerHTML = '<span class="status-dot offline"></span><span>Daemon: offline</span>';
  }
}

async function updateDaemonStatus() {
  try {
    const agents = await window.api.listAgents() || [];
    updateDaemonStatusFromAgents(agents);
  } catch {
    document.getElementById('daemon-status').innerHTML =
      '<span class="status-dot offline"></span><span>Daemon: offline</span>';
  }
}

async function toggleAgent(name, currentState) {
  try {
    if (currentState === 'online' || currentState === 'running' || currentState === 'idle') {
      await window.api.stopAgent(name);
      showToast(`Stopping ${name}...`, 'info');
      // Poll until stopped (up to 15s — daemon checks commands every 5s)
      for (let i = 0; i < 5; i++) {
        await new Promise(r => setTimeout(r, 3000));
        refreshDashboard();
        refreshAgentList();
        const status = await window.api.agentStatus();
        const agent = status[name];
        if (!agent || agent.state === 'stopped') {
          showToast(`${name} stopped`, 'success');
          break;
        }
      }
    } else {
      await window.api.startAgent(name);
      showToast(`Starting ${name}...`, 'info');
      // Poll until running (up to 30s — daemon needs time to connect)
      for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 3000));
        await refreshDashboard();
        const status = await window.api.agentStatus();
        const agent = status[name];
        if (agent && (agent.state === 'running' || agent.state === 'online')) {
          showToast(`${name} is now running`, 'success');
          break;
        }
      }
    }
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

// Daemon lifecycle is automatic — tied to Launcher app.
// Start All / Stop All buttons removed from UI.

// ---- Agent Actions (context menu) ----

function showAgentActions(name, type, state, network) {
  const isRunning = state === 'online' || state === 'running' || state === 'idle';
  const actions = [];

  if (isRunning) {
    actions.push(`<button class="btn modal-action-btn" data-action="toggle-agent" data-name="${esc(name)}" data-state="${esc(state)}">Stop</button>`);
  } else {
    actions.push(`<button class="btn modal-action-btn" data-action="toggle-agent" data-name="${esc(name)}" data-state="${esc(state)}">Start</button>`);
  }

  actions.push(`<button class="btn modal-action-btn" data-action="configure" data-type="${esc(type)}">Configure</button>`);
  if (LOGIN_BASED_TYPES.has(type)) {
    actions.push(`<button class="btn modal-action-btn" data-action="agent-login" data-type="${esc(type)}">Login</button>`);
  }

  if (network) {
    actions.push(`<button class="btn modal-action-btn" data-action="disconnect" data-name="${esc(name)}">Disconnect from Workspace</button>`);
    actions.push(`<button class="btn modal-action-btn" data-action="open-ws" data-name="${esc(name)}">Open Workspace in Browser</button>`);
    actions.push(`<button class="btn modal-action-btn" data-action="create-session" data-name="${esc(name)}" data-network="${esc(network)}">Create Session</button>`);
  } else {
    actions.push(`<button class="btn modal-action-btn" data-action="connect-workspace" data-name="${esc(name)}">Connect to Workspace</button>`);
  }

  actions.push(`<button class="btn modal-action-btn btn-danger" data-action="remove-agent" data-name="${esc(name)}">Remove Agent</button>`);

  showModal(`
    <h3>Agent: ${esc(name)}</h3>
    <div class="modal-actions-list">
      ${actions.join('')}
    </div>
    <button class="btn modal-close-btn" data-action="close-modal">Cancel</button>
  `);
}

async function disconnectAgent(name) {
  try {
    await window.api.disconnectWorkspace(name);
    showToast(`Disconnected ${name} from workspace`, 'success');
    window.api.signalReload();
    refreshDashboard();
    refreshAgentList();
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

async function openWorkspaceInBrowser(name) {
  try {
    const agents = await window.api.listAgents();
    const agent = agents.find((a) => a.name === name);
    if (!agent || !agent.network) {
      showToast('No workspace connected', 'warning');
      return;
    }
    // Look up workspace details (slug + token)
    const workspaces = await window.api.listWorkspaces();
    const ws = workspaces.find((w) => w.slug === agent.network || w.id === agent.network);
    const slug = (ws && ws.slug) || agent.network;
    let url = ws ? workspaceUrlFromConfig(ws) : `http://127.0.0.1:3001/${slug}`;
    if (ws && ws.token) url += `?token=${encodeURIComponent(ws.token)}`;
    window.api.openExternal(url);
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

// ---- Configure Agent Screen ----

async function openConfigureScreen(agentType) {
  showModal(`<div class="loading-text">Loading configuration...</div>`);

  try {
    const [fields, saved] = await Promise.all([
      window.api.getEnvFields(agentType),
      window.api.getAgentEnv(agentType),
    ]);

    if (!fields || fields.length === 0) {
      // Check if agent type requires login (e.g., Claude Code)
      const catalog = localOnlyCatalog(await window.api.getCatalog());
      const entry = catalog.find(c => c.name === agentType);
      const checkReady = entry?.check_ready;

      if (checkReady?.login_command) {
        // Agent uses login-based auth (not env vars)
        let loggedIn = false;
        try {
          const health = await window.api.healthCheck(agentType);
          loggedIn = health?.ready || false;
        } catch {}

        showModal(`
          <h3>Configure ${esc(agentType)}</h3>
          <p class="hint">This agent uses login-based authentication.</p>
          <div style="margin:16px 0;padding:12px;background:var(--bg-secondary);border-radius:var(--radius);">
            <span style="font-size:18px;">${loggedIn ? '✅' : '⚠️'}</span>
            <strong>${loggedIn ? 'Logged in' : 'Not logged in'}</strong>
            ${!loggedIn ? `<p class="hint" style="margin-top:8px;">${esc(checkReady.not_ready_message || 'Login required')}</p>` : ''}
          </div>
          <div style="display:flex;gap:8px;">
            <button class="btn btn-primary" id="btn-agent-login" data-login-cmd="${esc(checkReady.login_command)}">
              ${loggedIn ? 'Re-login' : 'Login'}
            </button>
            <button class="btn" data-action="close-modal">Close</button>
          </div>
        `);

        document.getElementById('btn-agent-login').addEventListener('click', async () => {
          const cmd = checkReady.login_command;
          showToast(`Opening terminal for ${cmd}... Complete login in the new window.`, 'info');
          try {
            // Open login command in a visible terminal window
            await window.api.openTerminal(cmd);
            // Give user time to complete login, then refresh
            setTimeout(() => openConfigureScreen(agentType), 5000);
          } catch (err) {
            showToast(`Failed to open terminal: ${err.message}`, 'error');
          }
        });
        return;
      }

      showModal(`
        <h3>Configure ${esc(agentType)}</h3>
        <p class="hint">No configuration required for this agent type.</p>
        <button class="btn" data-action="close-modal">Close</button>
      `);
      return;
    }

    const fieldsHtml = fields.map((f) => {
      const current = saved[f.name] || f.default || '';
      const required = f.required ? ' <span class="required">*</span>' : '';
      const inputType = f.password ? 'password' : 'text';
      const options = inputType === 'password' ? [] : getFieldOptions(f);
      const listId = options.length ? `cfg-list-${f.name}` : '';
      const presetHint = options.length
        ? `<div class="hint" style="margin-top:6px;">Presets: ${options.map((o) => esc(o.label)).join(' &middot; ')}</div>`
        : '';
      return `
        <div class="form-group">
          <label>${esc(f.description)}${required}</label>
          <input type="${inputType}" id="cfg-${f.name}" value="${esc(current)}" ${listId ? `list="${listId}"` : ''}
                 placeholder="${esc(f.placeholder || `Enter ${f.name}...`)}">
          ${listId ? `<datalist id="${listId}">${options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}</datalist>` : ''}
          ${presetHint}
        </div>`;
    }).join('');

    showModal(`
      <h3>Configure ${esc(agentType)}</h3>
      <p class="hint">Settings saved to ~/.nativeagents/env/</p>
      <div class="configure-form">
        ${fieldsHtml}
      </div>
      <div id="test-result"></div>
      <div class="modal-button-row">
        <button class="btn btn-primary" data-action="save-config" data-type="${esc(agentType)}">Save</button>
        <button class="btn" data-action="test-llm" data-type="${esc(agentType)}">Test Connection</button>
        <button class="btn" data-action="close-modal">Cancel</button>
      </div>
    `);
  } catch (err) {
    showModal(`
      <h3>Error</h3>
      <p>${esc(err.message)}</p>
      <button class="btn" data-action="close-modal">Close</button>
    `);
  }
}

async function saveConfig(agentType) {
  const fields = document.querySelectorAll('.configure-form input');
  const env = {};
  fields.forEach((input) => {
    const name = input.id.replace('cfg-', '');
    const val = input.value.trim();
    if (val) env[name] = val;
  });

  try {
    await window.api.saveAgentEnv(agentType, env);
    showToast('Configuration saved', 'success');
    closeModal();
    refreshDashboard();
    refreshAgentList();
  } catch (err) {
    showToast(`Error saving: ${err.message}`, 'error');
  }
}

async function testLLMConfig(agentType) {
  const fields = document.querySelectorAll('.configure-form input');
  const env = {};
  fields.forEach((input) => {
    const name = input.id.replace('cfg-', '');
    const val = input.value.trim();
    if (val) env[name] = val;
  });

  const resultEl = document.getElementById('test-result');
  if (!resultEl) return;

  resultEl.innerHTML = '<span class="test-loading">Testing...</span>';

  try {
    const result = await window.api.testLLM(env);
    if (result.success) {
      resultEl.innerHTML = `<span class="test-success">OK — model: ${esc(result.model)}, response: "${esc(result.response)}"</span>`;
    } else {
      resultEl.innerHTML = `<span class="test-error">${esc(result.error)}</span>`;
    }
  } catch (err) {
    resultEl.innerHTML = `<span class="test-error">${esc(err.message)}</span>`;
  }
}

// ---- Connect Workspace Screen ----

async function showConnectWorkspace(agentName) {
  showModal(`<div class="loading-text">Loading workspaces...</div>`);

  try {
    const networks = await window.api.listWorkspaces();

    let rows = '';
    if (networks && networks.length > 0) {
      rows = networks.map((n) => {
        const display = n.name || n.slug || n.id;
        const url = workspaceUrlFromConfig(n);
        return `<button class="btn modal-action-btn" data-action="do-connect-workspace" data-name="${esc(agentName)}" data-slug="${esc(n.slug || n.id)}">${esc(display)} — ${esc(url)}</button>`;
      }).join('');
    }

    showModal(`
      <h3>Connect '${esc(agentName)}' to Workspace</h3>
      <div class="modal-actions-list">
        ${rows}
        <button class="btn modal-action-btn" data-action="show-create-workspace" data-name="${esc(agentName)}">+ Create New Workspace</button>
        <button class="btn modal-action-btn" data-action="show-join-token" data-name="${esc(agentName)}">Join with Token</button>
      </div>
      <button class="btn modal-close-btn" data-action="close-modal">Cancel</button>
    `);
  } catch (err) {
    showModal(`
      <h3>Error</h3>
      <p>${esc(err.message)}</p>
      <button class="btn" data-action="close-modal">Close</button>
    `);
  }
}

async function doConnectWorkspace(agentName, slug) {
  try {
    showToast(`Connecting ${agentName} to workspace...`, 'info');
    await window.api.connectWorkspace(agentName, slug);
    window.api.signalReload();
    showToast(`Connected to ${slug}`, 'success');
    refreshDashboard();
    refreshAgentList();
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

function showCreateWorkspace(agentName) {
  showModal(`
    <h3>Create New Workspace</h3>
    <div class="form-group">
      <label>Workspace name</label>
      <input type="text" id="new-workspace-name" placeholder="my-workspace">
    </div>
    <div class="modal-button-row">
      <button class="btn btn-primary" data-action="do-create-workspace" data-name="${esc(agentName)}">Create</button>
      <button class="btn" data-action="close-modal">Cancel</button>
    </div>
  `);
  setTimeout(() => { const el = document.getElementById('new-workspace-name'); if (el) el.focus(); }, 100);
}

async function doCreateWorkspace(agentName) {
  const name = document.getElementById('new-workspace-name')?.value?.trim();
  if (!name) { showToast('Workspace name is required', 'warning'); return; }

  closeModal();
  try {
    showToast(`Creating workspace '${name}'...`, 'info');
    const result = await window.api.createWorkspace(name);
    showToast(`Workspace '${name}' created`, 'success');

    // Auto-connect the agent using the returned token
    if (result && result.token && agentName) {
      await window.api.connectWorkspace(agentName, result.token);
      window.api.signalReload();
      showToast(`Connected ${agentName} to ${name}`, 'success');
    }
    refreshDashboard();
    refreshAgentList();
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

function showJoinWithToken(agentName) {
  showModal(`
    <h3>Join Workspace with Token</h3>
    <div class="form-group">
      <label>Paste workspace token</label>
      <input type="text" id="workspace-token" placeholder="Paste token here...">
    </div>
    <div class="modal-button-row">
      <button class="btn btn-primary" data-action="do-join-token" data-name="${esc(agentName)}">Join</button>
      <button class="btn" data-action="close-modal">Cancel</button>
    </div>
  `);
  setTimeout(() => { const el = document.getElementById('workspace-token'); if (el) el.focus(); }, 100);
}

async function doJoinWithToken(agentName) {
  const token = document.getElementById('workspace-token')?.value?.trim();
  if (!token) { showToast('Token is required', 'warning'); return; }

  closeModal();
  try {
    showToast('Joining workspace...', 'info');
    await window.api.connectWorkspace(agentName, token);
    window.api.signalReload();
    showToast('Joined workspace', 'success');
    refreshDashboard();
    refreshAgentList();
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

// ---- Agents tab ----

document.getElementById('btn-add-agent').addEventListener('click', () => showNewAgentDialog());

async function showNewAgentDialog() {
  // First check which agent types are installed
  showModal(`<div class="loading-text">Loading installed types...</div>`);

  try {
    const catalog = localOnlyCatalog(await window.api.getCatalog());
    const installed = catalog.filter((c) => c.installed);
    const existingAgents = await window.api.listAgents();
    const existingNames = (existingAgents || []).map((agent) => agent.name);

    if (installed.length === 0) {
      showModal(`
        <h3>New Agent</h3>
        <p class="hint">No agent runtimes installed. Install one first.</p>
        <div class="modal-button-row">
          <button class="btn btn-primary" data-action="switch-tab" data-action-tab="install">Go to Install</button>
          <button class="btn" data-action="close-modal">Cancel</button>
        </div>
      `);
      return;
    }

    const typeOptions = installed.map((c) =>
      `<option value="${esc(c.name)}">${esc(c.label || c.name)}</option>`
    ).join('');

    showModal(`
      <h3>New Agent</h3>
      <div class="form-group">
        <label>Agent type</label>
        <select id="new-agent-type">${typeOptions}</select>
      </div>
      <div class="form-group">
        <label>Agent name</label>
        <input type="text" id="new-agent-name" placeholder="my-agent">
      </div>
      <div class="form-group">
        <label>Working directory (optional)</label>
        <input type="text" id="new-agent-path" placeholder="/path/to/project">
      </div>
      <div class="modal-button-row">
        <button class="btn btn-primary" data-action="do-add-agent">Create</button>
        <button class="btn" data-action="close-modal">Cancel</button>
      </div>
    `);

    // Auto-generate name
    const nameInput = document.getElementById('new-agent-name');
    const typeSelect = document.getElementById('new-agent-type');
    let lastAutoName = '';
    const generateName = () => {
      const type = typeSelect.value;
      const entry = installed.find((item) => item.name === type);
      const nextAutoName = buildUniqueAgentName(
        buildAutoAgentName(type, getCatalogDefaultModel(entry)),
        existingNames,
        nameInput.value.trim(),
      );
      const currentValue = nameInput.value.trim();
      if (!currentValue || currentValue === lastAutoName) {
        nameInput.value = nextAutoName;
      }
      nameInput.placeholder = nextAutoName;
      lastAutoName = nextAutoName;
    };
    typeSelect.addEventListener('change', generateName);
    generateName();
    setTimeout(() => nameInput.focus(), 100);
  } catch (err) {
    showModal(`
      <h3>Error</h3>
      <p>${esc(err.message)}</p>
      <button class="btn" data-action="close-modal">Close</button>
    `);
  }
}

async function doAddAgent() {
  const type = document.getElementById('new-agent-type')?.value;
  let name = document.getElementById('new-agent-name')?.value?.trim();
  const agentPath = document.getElementById('new-agent-path')?.value?.trim();

  if (!name) {
    name = document.getElementById('new-agent-name')?.placeholder || buildAutoAgentName(type, '');
  }

  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    showToast('Agent name can only contain letters, numbers, hyphens, and underscores', 'warning');
    return;
  }

  closeModal();

  try {
    await window.api.addAgent({ name, type, path: agentPath || undefined });
    showToast(`Agent '${name}' created`, 'success');
    // Open configure screen for the new agent
    openConfigureScreen(type);
    refreshAgentList();
    refreshDashboard();
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

async function refreshAgentList() {
  try {
    const agents = await window.api.listAgents();
    const listEl = document.getElementById('agent-list');

    if (!agents || agents.length === 0) {
      listEl.innerHTML = '<p class="hint" style="padding:20px 0;">No agents configured. Click "+ New Agent" to get started.</p>';
      return;
    }

    listEl.innerHTML = agents.map((a) => {
      const isRunning = a.state === 'online' || a.state === 'running' || a.state === 'idle';
      const slug = a.network || '';
      const wsDisplay = slug ? (a.networkName && a.networkName !== slug ? `${slug} (${a.networkName})` : slug) : '';
      const hasKey = a.env?.LLM_API_KEY || a.env?.OPENAI_API_KEY || a.env?.ANTHROPIC_API_KEY || a.env?.LOCAL_LLM_BASE_URL || a.env?.LOCAL_AGENT_MODEL || a.env?.LOCAL_REASONER_MODEL || a.env?.LOCAL_THINKER_MODEL || a.env?.LOCAL_CODER_MODEL;
      const currentModel = getAgentModel(a);
      const currentBaseUrl = getAgentBaseUrl(a);
      // Login-based agents (like Claude) don't need API keys in env — they use OAuth
      const isLoginBased = LOGIN_BASED_TYPES.has(a.type);
      const envDisplay = [];
      if (a.env?.LLM_BASE_URL || a.env?.OPENAI_BASE_URL || a.env?.LOCAL_LLM_BASE_URL) envDisplay.push(`API: ${a.env.LLM_BASE_URL || a.env.OPENAI_BASE_URL || a.env.LOCAL_LLM_BASE_URL}`);
      if (a.env?.LLM_MODEL || a.env?.OPENCLAW_MODEL || a.env?.LOCAL_AGENT_MODEL || a.env?.LOCAL_REASONER_MODEL || a.env?.LOCAL_THINKER_MODEL || a.env?.LOCAL_CODER_MODEL) envDisplay.push(`Model: ${a.env.LLM_MODEL || a.env.OPENCLAW_MODEL || a.env.LOCAL_AGENT_MODEL || a.env.LOCAL_REASONER_MODEL || a.env.LOCAL_THINKER_MODEL || a.env.LOCAL_CODER_MODEL}`);

      return `
        <div class="agent-list-item">
          <div class="agent-list-top">
            <div class="agent-list-info">
              <div class="agent-list-name-row">
                ${agentIcon(a.type, 28)}
                <h4>${esc(a.name)}</h4>
              </div>
              <span class="agent-type-label">${esc(getAgentDisplayType(a))}</span>
              <span class="agent-config-hint">
                ${hasKey ? '&#128273; API key set' : isLoginBased ? '&#128273; Configured (login)' : '<span class="text-warning">&#9888; No API key</span>'}
                ${envDisplay.length ? ' &middot; ' + envDisplay.map(esc).join(' &middot; ') : ''}
              </span>
              ${a.lastError ? `<span class="agent-error">${esc(a.lastError)}</span>` : ''}
            </div>
            <div class="agent-list-status">
              <span class="status-dot ${statusClass(a.state)}"></span>
              <span class="agent-state-text">${esc(displayState(a.state))}</span>
              ${wsDisplay ? `<span class="agent-ws-label">${esc(wsDisplay)}</span>` : '<span class="agent-ws-label muted">Not connected</span>'}
            </div>
          </div>
          <div class="agent-list-bottom">
            <div class="agent-list-actions">
              <button class="btn btn-sm${isRunning ? '' : ' btn-primary'}" data-action="toggle-agent" data-name="${esc(a.name)}" data-state="${esc(a.state)}">
                ${isRunning ? 'Stop' : 'Start'}
              </button>
              <button class="btn btn-sm" data-action="configure" data-type="${esc(a.type)}">Configure</button>
              ${LOCAL_AGENT_TYPES.has(a.type) && currentModel
                ? `<button class="btn btn-sm" data-action="delete-agent-model" data-name="${esc(a.name)}" data-model="${esc(currentModel)}" data-base-url="${esc(currentBaseUrl)}">Delete Model</button>`
                : ''
              }
              ${a.network
                ? `<button class="btn btn-sm" data-action="disconnect" data-name="${esc(a.name)}">Disconnect</button>
                   <button class="btn btn-sm" data-action="open-ws" data-name="${esc(a.name)}">Open Workspace</button>`
                : `<button class="btn btn-sm" data-action="connect-workspace" data-name="${esc(a.name)}">Connect</button>`
              }
            </div>
            <button class="btn btn-sm btn-danger" data-action="remove-agent" data-name="${esc(a.name)}">Remove</button>
          </div>
        </div>`;
    }).join('');
  } catch (err) {
    console.error('Agent list error:', err);
    showToast('Failed to load agents', 'error');
  }
}

async function removeAgent(name) {
  if (!confirm(`Remove agent '${name}'? This will stop it if running.`)) return;
  try {
    await window.api.removeAgent(name);
    showToast(`Agent '${name}' removed`, 'success');
    refreshAgentList();
    refreshDashboard();
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

async function deleteAgentModel(name, model, baseUrl) {
  if (!model) {
    showToast('No configured local model found for this agent', 'warning');
    return;
  }
  if (!confirm(`Delete local model '${model}' from your system?\n\nAgent '${name}' will need this model pulled again before it can run.`)) return;

  try {
    await window.api.deleteLocalModel({ model, baseUrl });
    showToast(`Deleted local model '${model}'`, 'success');
    refreshLocalModels();
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, 'error');
  }
}

async function showCreateSession(agentName, workspaceRef) {
  try {
    const agents = await window.api.listAgents();
    const sameWorkspace = (agents || []).filter((a) => a.network === workspaceRef);
    if (sameWorkspace.length === 0) {
      showToast('No agents connected to that workspace', 'warning');
      return;
    }

    const participantRows = sameWorkspace.map((a) => `
      <label style="display:flex;align-items:center;gap:8px;margin:6px 0;">
        <input type="checkbox" class="session-participant" value="${esc(a.name)}" ${a.name === agentName ? 'checked' : ''}>
        <span>${esc(a.name)} (${esc(getAgentDisplayType(a))})</span>
      </label>
    `).join('');

    showModal(`
      <h3>Create Session</h3>
      <div class="form-group">
        <label>Session title</label>
        <input type="text" id="session-title" placeholder="Feature discussion">
      </div>
      <div class="form-group">
        <label>Master agent</label>
        <select id="session-master">
          ${sameWorkspace.map((a) => `<option value="${esc(a.name)}" ${a.name === agentName ? 'selected' : ''}>${esc(a.name)}</option>`).join('')}
        </select>
      </div>
      <div class="form-group">
        <label>Participants</label>
        <div style="max-height:180px;overflow:auto;border:1px solid var(--border-color, #ddd);padding:10px;border-radius:8px;">
          ${participantRows}
        </div>
      </div>
      <div class="modal-button-row">
        <button class="btn btn-primary" id="create-session-confirm">Create Session</button>
        <button class="btn" data-action="close-modal">Cancel</button>
      </div>
    `);

    document.getElementById('create-session-confirm').addEventListener('click', async () => {
      const title = document.getElementById('session-title')?.value?.trim() || 'New Thread';
      const masterAgent = document.getElementById('session-master')?.value;
      const participants = [...document.querySelectorAll('.session-participant:checked')].map((el) => el.value);
      if (participants.length === 0) {
        showToast('Select at least one participant', 'warning');
        return;
      }
      try {
        await window.api.createSession(workspaceRef, {
          title,
          masterAgent,
          participants,
          createdBy: `human:${agentName}`,
        });
        closeModal();
        showToast(`Session '${title}' created`, 'success');
      } catch (err) {
        showToast(`Error: ${err.message}`, 'error');
      }
    });
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

// ---- Install tab ----

async function refreshInstallStatus() {
  await Promise.allSettled([
    refreshCatalog(),
    refreshLocalModels(),
  ]);
}

async function refreshLocalModels() {
  const container = document.getElementById('local-models-container');
  const summary = document.getElementById('local-models-summary');
  const baseUrl = getLocalModelBaseUrl();

  if (!container || !summary) return;

  summary.textContent = `Checking local models at ${baseUrl}...`;
  container.innerHTML = '<div class="loading-text">Loading local models...</div>';

  try {
    const models = await window.api.listLocalModels({ baseUrl });
    if (!models || models.length === 0) {
      summary.textContent = `No local models installed at ${baseUrl}`;
      container.innerHTML = '<p class="hint">No Ollama models are installed yet. Enter a tag above and install one manually.</p>';
      return;
    }

    summary.textContent = `${models.length} local model(s) installed at ${baseUrl}`;
    container.innerHTML = `
      <div class="catalog-list">
        ${models.map((model) => `
          <div class="catalog-row" data-model="${esc(model.name)}">
            <div class="catalog-info">
              <div class="catalog-text">
                <span class="catalog-name">${esc(model.name)}</span>
                <span class="catalog-desc">${esc(formatBytes(model.size))} · Updated ${esc(formatTimestamp(model.modifiedAt))}</span>
              </div>
            </div>
            <div class="catalog-actions">
              <button class="btn btn-sm btn-danger" data-action="remove-local-model" data-model="${esc(model.name)}" data-base-url="${esc(baseUrl)}">Remove</button>
            </div>
          </div>
        `).join('')}
      </div>
    `;
  } catch (err) {
    summary.textContent = `Could not reach ${baseUrl}`;
    container.innerHTML = `<p class="hint">Failed to load local models: ${esc(err.message)}</p>`;
  }
}

async function runLocalModelOperation(title, subtitle, task) {
  closeModal();
  const content = document.getElementById('content');
  document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
  const oldProgress = document.getElementById('install-progress-overlay');
  if (oldProgress) oldProgress.remove();

  const progressView = document.createElement('div');
  progressView.id = 'install-progress-overlay';
  progressView.className = 'install-progress-view';
  progressView.innerHTML = `
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:20px;">
      <div>
        <h1 style="margin-bottom:2px;">${esc(title)}</h1>
        <p class="hint" style="margin:0;">${esc(subtitle)}</p>
      </div>
    </div>
    <pre class="log-viewer install-log" id="install-live-log" style="min-height:300px;max-height:calc(100vh - 200px);"></pre>
    <div id="install-done-bar" style="display:none;margin-top:16px;">
      <button class="btn btn-primary" id="install-back-btn">Back to Install</button>
    </div>`;
  content.appendChild(progressView);

  const logEl = document.getElementById('install-live-log');
  const doneBar = document.getElementById('install-done-bar');
  window.api.removeInstallOutputListener();
  window.api.onInstallOutput((data) => {
    logEl.textContent += data;
    logEl.scrollTop = logEl.scrollHeight;
  });

  try {
    await task();
    logEl.textContent += '\nOperation finished.\n';
  } catch (err) {
    logEl.textContent += `\nError: ${err.message}\n`;
  }

  window.api.removeInstallOutputListener();
  doneBar.style.display = 'block';
  document.getElementById('install-back-btn').addEventListener('click', async () => {
    const overlay = document.getElementById('install-progress-overlay');
    if (overlay) overlay.remove();
    switchTab('install');
    await refreshLocalModels();
    refreshAgentList();
    refreshDashboard();
  });
}

async function installLocalModelFromInstallTab() {
  const model = document.getElementById('local-model-tag-input')?.value?.trim();
  const baseUrl = getLocalModelBaseUrl();
  if (!model) {
    showToast('Enter a model tag to install', 'warning');
    return;
  }

  await runLocalModelOperation(
    `Installing ${model}`,
    `Pulling model from ${baseUrl}`,
    () => window.api.installLocalModel({ model, baseUrl })
  );
}

async function removeLocalModelFromInstallTab(model, baseUrl) {
  if (!model) return;
  if (!confirm(`Remove local model '${model}' from your system?`)) return;

  await runLocalModelOperation(
    `Removing ${model}`,
    `Deleting model from ${baseUrl || getLocalModelBaseUrl()}`,
    () => window.api.deleteLocalModel({ model, baseUrl: baseUrl || getLocalModelBaseUrl() })
  );
}

async function removeAllLocalModelsFromInstallTab() {
  const baseUrl = getLocalModelBaseUrl();
  let models;
  try {
    models = await window.api.listLocalModels({ baseUrl });
  } catch (err) {
    showToast(`Failed to load models: ${err.message}`, 'error');
    return;
  }

  if (!models || models.length === 0) {
    showToast('No local models to remove', 'warning');
    return;
  }

  if (!confirm(`Remove all ${models.length} local models from your system?\n\nThis will free disk space but agents will need the models pulled again before they can run.`)) {
    return;
  }

  await runLocalModelOperation(
    'Removing all local models',
    `Deleting ${models.length} model(s) from ${baseUrl}`,
    async () => {
      for (const model of models) {
        await window.api.deleteLocalModel({ model: model.name, baseUrl });
      }
    }
  );
}

async function resetNativeAgentsFromInstallTab() {
  const baseUrl = getLocalModelBaseUrl();
  const confirmed = confirm(
    `Reset NativeAgents on this machine?\n\nThis will:\n- stop the local daemon\n- remove configured agents and saved workspaces\n- remove saved local model/API settings\n- remove all installed Ollama models at ${baseUrl}\n\nYou will need to provision agents again afterward.`
  );
  if (!confirmed) return;

  await runLocalModelOperation(
    'Resetting NativeAgents',
    'Removing local models and clearing NativeAgents configuration',
    () => window.api.resetLocalSetup({ baseUrl, removeModels: true, clearConfig: true })
  );
}

async function refreshCatalog() {
  const container = document.getElementById('catalog-table-container');

  try {
    const catalog = localOnlyCatalog(await window.api.getCatalog());

    if (!catalog || catalog.length === 0) {
      container.innerHTML = '<p class="hint">No local agent runtimes available.</p>';
      return;
    }

    const rows = catalog.map((c) => `
      <div class="catalog-row ${c.installed ? 'installed' : ''}" data-name="${esc(c.name)}">
        <div class="catalog-info">
          ${agentIcon(c.name, 28)}
          <div class="catalog-text">
            <span class="catalog-name">${esc(c.label || c.name)}</span>
            <span class="catalog-desc">${esc(c.description || '')}</span>
            <span class="support-icons">
              <span class="support-icon ${c.support && c.support.install ? 'on' : 'off'}" title="Install supported">&#x2B07;</span>
              <span class="support-icon ${c.support && c.support.workspace ? 'on' : 'off'}" title="Workspace supported">&#x1F310;</span>
              <span class="support-icon ${c.support && c.support.collaboration ? 'on' : 'off'}" title="Collaboration supported">&#x1F91D;</span>
            </span>
          </div>
        </div>
        <div class="catalog-status">
          ${c.installed
            ? (c.location === 'builtin'
              ? '<span class="badge badge-info" title="Built into the local-only NativeAgents catalog">built-in</span>'
              : c.managed === false
              ? '<span class="badge badge-info" title="Installed outside NativeAgents (system/global)">global</span>'
              : '<span class="badge badge-success">installed</span>')
            : '<span class="badge badge-warning">not installed</span>'}
        </div>
        <div class="catalog-actions">
          <button class="btn btn-sm" data-action="install-catalog" data-name="${esc(c.name)}" data-installed="${c.installed}">
            ${c.location === 'builtin' ? 'Built-in' : (c.installed && c.managed !== false ? 'Update' : 'Install')}
          </button>
          ${c.installed && c.managed !== false && c.location !== 'builtin' ? `<button class="btn btn-sm btn-danger" data-action="uninstall-catalog" data-name="${esc(c.name)}">Uninstall</button>` : ''}
        </div>
      </div>
    `).join('');

    container.innerHTML = `<div class="catalog-list">${rows}</div>`;
    // Apply any existing search filter
    const searchInput = document.getElementById('catalog-search-input');
    if (searchInput && searchInput.value) filterCatalog(searchInput.value);
  } catch (err) {
    container.innerHTML = `<p class="hint">Failed to load catalog: ${esc(err.message)}</p>`;
  }
}

function filterCatalog(query) {
  const q = query.toLowerCase();
  document.querySelectorAll('.catalog-row').forEach((row) => {
    const text = row.textContent.toLowerCase();
    row.style.display = text.includes(q) ? '' : 'none';
  });
}

async function installCatalogItem(name, isInstalled) {
  const verb = isInstalled ? 'Update' : 'Install';
  const catalog = localOnlyCatalog(await window.api.getCatalog());
  const entry = catalog.find((c) => c.name === name);

  if (entry && entry.location === 'builtin') {
    const workspaces = await window.api.listWorkspaces();
    const existingAgents = await window.api.listAgents();
    const existingNames = (existingAgents || []).map((agent) => agent.name);
    const modelFieldName = modelEnvNameForType(name);
    const modelField = getFieldDefault(entry, modelFieldName, '');
    const modelOptions = getFieldOptions(getEntryField(entry, modelFieldName));
    const defaultAgentName = buildUniqueAgentName(buildAutoAgentName(name, modelField), existingNames);

    showModal(`
      <h3>${verb} ${esc(entry.label || name)}</h3>
      <div class="form-group">
        <label>Agent name</label>
        <input type="text" id="provision-agent-name" value="${esc(defaultAgentName)}">
      </div>
      <div class="form-group">
        <label>Model preset</label>
        <select id="provision-agent-model-preset">
          ${modelOptions.map((option) => `<option value="${esc(option.value)}" ${option.value === modelField ? 'selected' : ''}>${esc(option.label)}</option>`).join('')}
          <option value="__custom">Custom</option>
        </select>
        <div class="hint">Pick lightweight, balanced, or bigger presets. You can still type any custom Ollama tag below.</div>
      </div>
      <div class="form-group">
        <label>Model</label>
        <input type="text" id="provision-agent-model" list="provision-agent-model-list" value="${esc(modelField)}">
        <datalist id="provision-agent-model-list">
          ${modelOptions.map((option) => `<option value="${esc(option.value)}">${esc(option.label)}</option>`).join('')}
        </datalist>
      </div>
      <div class="form-group">
        <label>Local endpoint</label>
        <input type="text" id="provision-agent-base-url" value="http://127.0.0.1:11434/v1">
      </div>
      <div class="form-group">
        <label style="display:flex;align-items:center;gap:8px;">
          <input type="checkbox" id="provision-agent-low-memory" checked>
          <span>Low-memory mode (recommended on 8GB RAM)</span>
        </label>
        <div class="hint">Keeps replies shorter and reduces CPU/RAM pressure.</div>
      </div>
      <div class="form-group">
        <label>Workspace</label>
        <select id="provision-agent-workspace">
          <option value="">No workspace</option>
          ${workspaces.map((w) => `<option value="${esc(w.slug || w.id)}">${esc(w.name || w.slug || w.id)}</option>`).join('')}
        </select>
      </div>
      <div class="form-group">
        <label>Working directory (optional)</label>
        <input type="text" id="provision-agent-path" placeholder="/path/to/project">
      </div>
      <div class="modal-button-row">
        <button class="btn btn-primary" id="provision-agent-confirm">${verb}</button>
        <button class="btn" data-action="close-modal">Cancel</button>
      </div>
    `);

    const presetSelect = document.getElementById('provision-agent-model-preset');
    const modelInput = document.getElementById('provision-agent-model');
    const nameInput = document.getElementById('provision-agent-name');
    let lastAutoName = defaultAgentName;
    const syncAutoName = () => {
      if (!nameInput || !modelInput) return;
      const nextAutoName = buildUniqueAgentName(
        buildAutoAgentName(name, modelInput.value.trim()),
        existingNames,
        nameInput.value.trim(),
      );
      const currentValue = nameInput.value.trim();
      if (!currentValue || currentValue === lastAutoName) {
        nameInput.value = nextAutoName;
      }
      lastAutoName = nextAutoName;
    };
    if (presetSelect && modelInput) {
      presetSelect.addEventListener('change', () => {
        if (presetSelect.value && presetSelect.value !== '__custom') {
          modelInput.value = presetSelect.value;
        }
        syncAutoName();
      });
      modelInput.addEventListener('input', syncAutoName);
    }

    document.getElementById('provision-agent-confirm').addEventListener('click', async () => {
      const agentName = document.getElementById('provision-agent-name')?.value?.trim();
      const model = document.getElementById('provision-agent-model')?.value?.trim();
      const baseUrl = document.getElementById('provision-agent-base-url')?.value?.trim();
      const lowMemoryMode = !!document.getElementById('provision-agent-low-memory')?.checked;
      const workspaceRef = document.getElementById('provision-agent-workspace')?.value?.trim();
      const agentPath = document.getElementById('provision-agent-path')?.value?.trim();

      if (!agentName) {
        showToast('Agent name is required', 'warning');
        return;
      }

      closeModal();
      const content = document.getElementById('content');
      document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
      const oldProgress = document.getElementById('install-progress-overlay');
      if (oldProgress) oldProgress.remove();

      const progressView = document.createElement('div');
      progressView.id = 'install-progress-overlay';
      progressView.className = 'install-progress-view';
      progressView.innerHTML = `
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:20px;">
          ${agentIcon(name, 32)}
          <div>
            <h1 style="margin-bottom:2px;">Provisioning ${esc(agentName)}</h1>
            <p class="hint" style="margin:0;">Installing ${esc(model || 'model')}, saving config, and connecting workspace.</p>
          </div>
        </div>
        <pre class="log-viewer install-log" id="install-live-log" style="min-height:300px;max-height:calc(100vh - 200px);"></pre>
        <div id="install-done-bar" style="display:none;margin-top:16px;">
          <button class="btn btn-primary" id="install-back-btn">Back to Install</button>
        </div>`;
      content.appendChild(progressView);

      const logEl = document.getElementById('install-live-log');
      const doneBar = document.getElementById('install-done-bar');
      window.api.onInstallOutput((data) => {
        logEl.textContent += data;
        logEl.scrollTop = logEl.scrollHeight;
      });

      try {
        await window.api.provisionLocalAgent({
          type: name,
          name: agentName,
          model,
          baseUrl,
          lowMemoryMode,
          workspaceRef: workspaceRef || undefined,
          path: agentPath || undefined,
        });
        logEl.textContent += `\nProvisioning finished.\n`;
      } catch (err) {
        logEl.textContent += `\nError: ${err.message}\n`;
      }

      window.api.removeInstallOutputListener();
      doneBar.style.display = 'block';
      document.getElementById('install-back-btn').addEventListener('click', () => {
        const overlay = document.getElementById('install-progress-overlay');
        if (overlay) overlay.remove();
        switchTab('install');
        refreshAgentList();
        refreshDashboard();
      });
    });
    return;
  }

  // Confirmation modal
  const confirmed = await new Promise((resolve) => {
    showModal(`
      <div style="text-align:center;padding:8px 0;">
        ${agentIcon(name, 40)}
        <h3 style="margin-top:12px;">${verb} ${esc(name)}?</h3>
        <p class="hint" style="margin:12px 0 20px;">This will activate the selected local agent profile in NativeAgents.</p>
        <div class="modal-button-row" style="justify-content:center;">
          <button class="btn btn-primary" id="confirm-install-yes">${verb}</button>
          <button class="btn" id="confirm-install-no">Cancel</button>
        </div>
      </div>
    `);
    document.getElementById('confirm-install-yes').addEventListener('click', () => { closeModal(); resolve(true); });
    document.getElementById('confirm-install-no').addEventListener('click', () => { closeModal(); resolve(false); });
  });
  if (!confirmed) return;

  // Switch to dedicated install view — hide tabs, show progress overlay
  const content = document.getElementById('content');
  document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
  // Remove any previous progress view
  const oldProgress = document.getElementById('install-progress-overlay');
  if (oldProgress) oldProgress.remove();

  const progressView = document.createElement('div');
  progressView.id = 'install-progress-overlay';
  progressView.className = 'install-progress-view';
  progressView.innerHTML = `
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:20px;">
        ${agentIcon(name, 32)}
        <div>
          <h1 style="margin-bottom:2px;">${verb} ${esc(name)}</h1>
          <p class="hint" style="margin:0;">Full installation log is shown below.</p>
        </div>
      </div>
      <pre class="log-viewer install-log" id="install-live-log" style="min-height:300px;max-height:calc(100vh - 200px);"></pre>
      <div id="install-done-bar" style="display:none;margin-top:16px;">
        <button class="btn btn-primary" id="install-back-btn">Back to Install</button>
      </div>`;
  content.appendChild(progressView);

  const logEl = document.getElementById('install-live-log');
  const doneBar = document.getElementById('install-done-bar');

  // D22: Check dependencies
  try {
    const catalog = localOnlyCatalog(await window.api.getCatalog());
    const entry = catalog.find(c => c.name === name);
    if (entry && entry.requires) {
      for (const dep of entry.requires) {
        const depName = dep === 'nodejs' ? 'node' : dep;
        logEl.textContent += `Checking dependency: ${dep}... `;
        try {
          const check = await window.api.healthCheck(depName);
          if (check && check.installed) {
            logEl.textContent += `OK (${check.version || 'found'})\n`;
          } else {
            logEl.textContent += `NOT FOUND\n\n⚠ Please install ${dep} first.\n`;
            doneBar.style.display = 'block';
            document.getElementById('install-back-btn').addEventListener('click', () => {
              const overlay = document.getElementById('install-progress-overlay');
              if (overlay) overlay.remove();
              // switchTab will re-add .active to the correct tab
              switchTab('install');
            });
            return;
          }
        } catch {
          logEl.textContent += `OK (assumed)\n`;
        }
      }
    }
  } catch {}

  logEl.textContent += `\n`;

  // Listen for streaming output
  let lastOutputTime = Date.now();
  window.api.onInstallOutput((data) => {
    // Remove progress spinner before appending real output
    if (progressLine && logEl.textContent.endsWith(progressLine)) {
      logEl.textContent = logEl.textContent.slice(0, -progressLine.length);
    }
    logEl.textContent += data;
    logEl.scrollTop = logEl.scrollHeight;
    lastOutputTime = Date.now();
  });

  // Show progress inside the log panel while npm is silent
  const spinChars = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'];
  let spinIdx = 0;
  let progressLine = '';
  const startTime = Date.now();
  const timerInterval = setInterval(() => {
    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    const silentFor = Math.floor((Date.now() - lastOutputTime) / 1000);
    if (silentFor > 2) {
      // Remove previous progress line if present
      if (progressLine && logEl.textContent.endsWith(progressLine)) {
        logEl.textContent = logEl.textContent.slice(0, -progressLine.length);
      }
      spinIdx = (spinIdx + 1) % spinChars.length;
      progressLine = `${spinChars[spinIdx]} Downloading and installing packages... (${elapsed}s elapsed)`;
      logEl.textContent += progressLine;
      logEl.scrollTop = logEl.scrollHeight;
    }
  }, 200);

  try {
    await window.api.installAgentTypeStreaming(name);
    logEl.textContent += `\n✓ ${name} installed successfully.\n`;
  } catch (err) {
    logEl.textContent += `\n✗ Error: ${err.message}\n`;
  }

  clearInterval(timerInterval);
  if (progressLine && logEl.textContent.endsWith(progressLine)) {
    logEl.textContent = logEl.textContent.slice(0, -progressLine.length);
  }

  window.api.removeInstallOutputListener();
  doneBar.style.display = 'block';
  document.getElementById('install-back-btn').addEventListener('click', () => {
    // Remove progress overlay and restore tabs
    const overlay = document.getElementById('install-progress-overlay');
    if (overlay) overlay.remove();
    // switchTab will re-add .active to the correct tab
    switchTab('install');
  });
}

async function uninstallCatalogItem(name) {
  // Confirmation modal
  const confirmed = await new Promise((resolve) => {
    showModal(`
      <div style="text-align:center;padding:8px 0;">
        ${agentIcon(name, 40)}
        <h3 style="margin-top:12px;">Uninstall ${esc(name)}?</h3>
        <p class="hint" style="margin:12px 0 20px;">This will remove ${esc(name)} from your system.</p>
        <div class="modal-button-row" style="justify-content:center;">
          <button class="btn btn-danger" id="confirm-install-yes">Uninstall</button>
          <button class="btn" id="confirm-install-no">Cancel</button>
        </div>
      </div>
    `);
    document.getElementById('confirm-install-yes').addEventListener('click', () => { closeModal(); resolve(true); });
    document.getElementById('confirm-install-no').addEventListener('click', () => { closeModal(); resolve(false); });
  });
  if (!confirmed) return;

  const content = document.getElementById('content');
  document.querySelectorAll('.tab-content').forEach(el => el.classList.remove('active'));
  const oldProgress = document.getElementById('install-progress-overlay');
  if (oldProgress) oldProgress.remove();

  const progressView = document.createElement('div');
  progressView.id = 'install-progress-overlay';
  progressView.className = 'install-progress-view';
  progressView.innerHTML = `
      <div style="display:flex;align-items:center;gap:12px;margin-bottom:20px;">
        ${agentIcon(name, 32)}
        <div>
          <h1 style="margin-bottom:2px;">Uninstalling ${esc(name)}</h1>
          <p class="hint" style="margin:0;">Full uninstallation log is shown below.</p>
        </div>
      </div>
      <pre class="log-viewer install-log" id="install-live-log" style="min-height:300px;max-height:calc(100vh - 200px);"></pre>
      <div id="install-done-bar" style="display:none;margin-top:16px;">
        <button class="btn btn-primary" id="install-back-btn">Back to Install</button>
      </div>`;
  content.appendChild(progressView);

  const logEl = document.getElementById('install-live-log');
  const doneBar = document.getElementById('install-done-bar');

  let lastOutputTime = Date.now();
  window.api.onInstallOutput((data) => {
    // Remove progress line before appending real output
    if (progressLine && logEl.textContent.endsWith(progressLine)) {
      logEl.textContent = logEl.textContent.slice(0, -progressLine.length);
    }
    logEl.textContent += data;
    logEl.scrollTop = logEl.scrollHeight;
    lastOutputTime = Date.now();
  });

  const spinChars = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'];
  let spinIdx = 0;
  let progressLine = '';
  const startTime = Date.now();
  const timerInterval = setInterval(() => {
    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    const silentFor = Math.floor((Date.now() - lastOutputTime) / 1000);
    if (silentFor > 2) {
      if (progressLine && logEl.textContent.endsWith(progressLine)) {
        logEl.textContent = logEl.textContent.slice(0, -progressLine.length);
      }
      spinIdx = (spinIdx + 1) % spinChars.length;
      progressLine = `${spinChars[spinIdx]} Removing packages... (${elapsed}s elapsed)`;
      logEl.textContent += progressLine;
      logEl.scrollTop = logEl.scrollHeight;
    }
  }, 200);

  try {
    await window.api.uninstallAgentTypeStreaming(name);
    logEl.textContent += `\n✓ ${name} uninstalled successfully.\n`;
  } catch (err) {
    logEl.textContent += `\n✗ Error: ${err.message}\n`;
  }

  clearInterval(timerInterval);
  if (progressLine && logEl.textContent.endsWith(progressLine)) {
    logEl.textContent = logEl.textContent.slice(0, -progressLine.length);
  }
  window.api.removeInstallOutputListener();
  doneBar.style.display = 'block';
  document.getElementById('install-back-btn').addEventListener('click', () => {
    // Remove progress overlay and restore tabs
    const overlay = document.getElementById('install-progress-overlay');
    if (overlay) overlay.remove();
    // switchTab will re-add .active to the correct tab
    switchTab('install');
  });
}

// SDK install button removed — agent-connector is bundled with the app

// ---- Logs tab ----

async function refreshLogs() {
  try {
    const filter = document.getElementById('log-agent-filter').value;
    const result = await window.api.agentLogs(filter, 500);
    const viewer = document.getElementById('log-viewer');
    if (result.lines && result.lines.length > 0) {
      viewer.textContent = result.lines.join('\n');
      viewer.scrollTop = viewer.scrollHeight;
    } else {
      viewer.textContent = 'No logs available.\n\nLogs appear here after the daemon starts.';
    }
  } catch (err) {
    document.getElementById('log-viewer').textContent = 'Error loading logs: ' + err.message;
  }

  // Populate agent filter dropdown
  try {
    const agents = await window.api.listAgents();
    const select = document.getElementById('log-agent-filter');
    const current = select.value;
    const existingOptions = new Set();
    select.querySelectorAll('option').forEach((o) => existingOptions.add(o.value));

    (agents || []).forEach((a) => {
      if (!existingOptions.has(a.name)) {
        const opt = document.createElement('option');
        opt.value = a.name;
        opt.textContent = a.name;
        if (a.name === current) opt.selected = true;
        select.appendChild(opt);
      }
    });
  } catch {}
}

document.getElementById('btn-refresh-logs').addEventListener('click', refreshLogs);
document.getElementById('btn-copy-logs').addEventListener('click', () => {
  const logs = document.getElementById('log-viewer').textContent;
  navigator.clipboard.writeText(logs).then(() => {
    showToast('Logs copied to clipboard', 'success');
  }).catch(() => {
    showToast('Failed to copy logs', 'error');
  });
});
document.getElementById('log-agent-filter').addEventListener('change', refreshLogs);
document.getElementById('catalog-search-input').addEventListener('input', (e) => filterCatalog(e.target.value));
document.getElementById('local-model-base-url').addEventListener('change', refreshLocalModels);
document.getElementById('local-model-tag-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    installLocalModelFromInstallTab();
  }
});

// ---- Settings tab ----

document.getElementById('link-docs').addEventListener('click', (e) => {
  e.preventDefault();
  window.api.openExternal('https://docs.nativeagents.com');
});

(async () => {
  try {
    const startOnBoot = await window.api.getSetting('startOnBoot');
    const minimizeToTray = await window.api.getSetting('minimizeToTray');
    if (startOnBoot !== undefined) document.getElementById('setting-start-on-boot').checked = !!startOnBoot;
    if (minimizeToTray !== undefined) document.getElementById('setting-minimize-to-tray').checked = !!minimizeToTray;
  } catch {}
})();

document.getElementById('setting-start-on-boot').addEventListener('change', (e) => {
  window.api.setSetting('startOnBoot', e.target.checked);
});
document.getElementById('setting-minimize-to-tray').addEventListener('change', (e) => {
  window.api.setSetting('minimizeToTray', e.target.checked);
});

// ---- Utilities ----

function esc(str) {
  if (str == null) return '';
  const div = document.createElement('div');
  div.textContent = String(str);
  return div.innerHTML;
}

function displayState(state) {
  if (state === 'idle') return 'running';
  return state || 'stopped';
}

function statusClass(state) {
  if (state === 'online' || state === 'running' || state === 'idle' || state === 'idle') return 'online';
  if (state === 'starting' || state === 'reconnecting') return 'starting';
  return 'offline';
}

// ---- D25: Activity log ----

const activityEntries = [];
const MAX_ACTIVITY = 50;

function addActivity(msg) {
  const now = new Date();
  const time = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  activityEntries.unshift({ time, msg });
  if (activityEntries.length > MAX_ACTIVITY) activityEntries.length = MAX_ACTIVITY;
  renderActivity();
}

function renderActivity() {
  const el = document.getElementById('activity-log');
  if (!el) return;
  if (activityEntries.length === 0) {
    el.innerHTML = '<span class="hint">No activity yet. Start an agent to see events.</span>';
    return;
  }
  el.innerHTML = activityEntries.map(e =>
    `<div class="activity-log-entry"><span class="activity-log-time">${esc(e.time)}</span><span class="activity-log-msg">${esc(e.msg)}</span></div>`
  ).join('');
}

// Override showToast to also add to activity log
const _origShowToast = showToast;
showToast = function(message, type) {
  _origShowToast(message, type);
  addActivity(message);
};

// ---- D28: Auto-refresh logs ----

let logAutoRefreshInterval = null;

function startLogAutoRefresh() {
  stopLogAutoRefresh();
  logAutoRefreshInterval = setInterval(() => {
    const autoEl = document.getElementById('log-auto-refresh');
    const activeTab = document.querySelector('.nav-item.active');
    if (autoEl && autoEl.checked && activeTab && activeTab.dataset.tab === 'logs') {
      refreshLogs();
    }
  }, 3000);
}

function stopLogAutoRefresh() {
  if (logAutoRefreshInterval) { clearInterval(logAutoRefreshInterval); logAutoRefreshInterval = null; }
}

startLogAutoRefresh();

// ---- D29: Workspace URL display in Settings ----

async function refreshSettingsWorkspaces() {
  const el = document.getElementById('settings-workspaces');
  if (!el) return;
  try {
    const workspaces = await window.api.listWorkspaces();
    if (!workspaces || workspaces.length === 0) {
      el.innerHTML = '<span class="hint">No workspaces configured.</span>';
      return;
    }
    el.innerHTML = `<ul class="workspace-url-list">${workspaces.map(w => {
      const slug = w.slug || w.id;
      const name = w.name || slug;
      const url = workspaceUrlFromConfig(w);
      return `<li class="workspace-url-item">
        <span class="workspace-url-name">${esc(name)}</span>
        <span class="workspace-url-link" data-action="open-external" data-url="${esc(url)}${w.token ? '?token=' + encodeURIComponent(w.token) : ''}">${esc(url)}</span>
      </li>`;
    }).join('')}</ul>`;
  } catch {
    el.innerHTML = '<span class="hint">Failed to load workspaces.</span>';
  }
}

async function refreshSettingsRuntime() {
  try {
    const info = await window.api.runtimeInfo();
    const set = (id, value, color) => {
      const el = document.getElementById(id);
      if (el) { el.textContent = value; el.style.color = color; }
    };
    set('settings-nodejs-version', info.nodeVersion || 'Not installed', info.nodeVersion ? 'var(--success)' : 'var(--danger)');
    set('settings-npm-version', info.npmVersion ? `v${info.npmVersion}` : 'Not installed', info.npmVersion ? 'var(--success)' : 'var(--danger)');
    set('settings-core-version', info.coreVersion ? `v${info.coreVersion}` : 'Not installed', info.coreVersion ? 'var(--success)' : 'var(--danger)');
    if (info.latestVersion) {
      const upToDate = info.coreVersion === info.latestVersion;
      set('settings-core-latest', `v${info.latestVersion}${upToDate ? ' (up to date)' : ' (update available)'}`, upToDate ? 'var(--success)' : 'var(--warning)');
    } else {
      set('settings-core-latest', 'Unable to check', 'var(--text-muted)');
    }
  } catch {}
}

// ---- Update About version ----

(async () => {
  try {
    const status = await window.api.pythonStatus();
    const aboutEl = document.getElementById('about-version');
    if (aboutEl) aboutEl.textContent = `v${status.sdkVersion}`;
  } catch {}
})();

// ---- Periodic refresh ----

setInterval(() => {
  const activeTab = document.querySelector('.nav-item.active');
  if (activeTab) {
    const tab = activeTab.dataset.tab;
    if (tab === 'dashboard') refreshDashboard();
    if (tab === 'settings') { refreshSettingsWorkspaces(); refreshSettingsRuntime(); }
  }
  updateDaemonStatus();
}, 5000);

// ---- Core library update banner ----
if (window.api.onCoreUpdate) {
  window.api.onCoreUpdate(({ current, latest }) => {
    const banner = document.getElementById('update-banner');
    if (!banner) return;
    banner.style.display = 'block';
    banner.innerHTML = `
      <div style="background:rgba(95,124,255,0.12);border:1px solid rgba(95,124,255,0.28);border-radius:6px;padding:8px 10px;margin-bottom:8px;font-size:11px;">
        <div style="font-weight:600;color:#c7d2fe;margin-bottom:4px;">Update available</div>
        <div style="color:#a7b1d1;margin-bottom:6px;">v${current} → v${latest}</div>
        <button id="btn-update-core" class="btn btn-sm btn-primary" style="width:100%;font-size:11px;">Update Now</button>
      </div>`;
    document.getElementById('btn-update-core').addEventListener('click', async () => {
      const btn = document.getElementById('btn-update-core');
      btn.textContent = 'Updating...';
      btn.disabled = true;
      try {
        const result = await window.api.updateCore();
        if (result.success) {
          banner.innerHTML = `<div style="background:rgba(52,211,153,0.12);border:1px solid rgba(52,211,153,0.24);border-radius:6px;padding:8px 10px;margin-bottom:8px;font-size:11px;color:#86efac;">Updated to v${result.version}</div>`;
          document.getElementById('sdk-version').textContent = 'Core: v' + result.version;
          setTimeout(() => { banner.style.display = 'none'; }, 5000);
        } else {
          showToast('Update failed: ' + result.error, 'error');
          btn.textContent = 'Retry';
          btn.disabled = false;
        }
      } catch (err) {
        showToast('Update failed: ' + err.message, 'error');
        btn.textContent = 'Retry';
        btn.disabled = false;
      }
    });
  });
}

// ---- Delegated click handler ----
// CSP blocks inline onclick; use data-action attributes + delegation instead.

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;

  const action = btn.dataset.action;
  const name = btn.dataset.name || '';
  const type = btn.dataset.type || '';
  const state = btn.dataset.state || '';
  const network = btn.dataset.network || '';
  const slug = btn.dataset.slug || '';
  const tab = btn.dataset.actionTab || '';
  const model = btn.dataset.model || '';
  const baseUrl = btn.dataset.baseUrl || '';

  // Close modal for actions triggered from inside a modal
  const inModal = !!btn.closest('.modal');
  const autoClose = ['switch-tab', 'toggle-agent', 'configure', 'disconnect',
    'open-ws', 'remove-agent', 'connect-workspace', 'do-connect-workspace',
    'show-create-workspace', 'show-join-token'];
  if (inModal && autoClose.includes(action)) closeModal();

  switch (action) {
    case 'switch-tab': switchTab(tab); break;
    case 'toggle-agent': toggleAgent(name, state); break;
    case 'show-agent-actions': showAgentActions(name, type, state, network); break;
    case 'create-session': showCreateSession(name, network); break;
    case 'configure': openConfigureScreen(type); break;
    case 'disconnect': disconnectAgent(name); break;
    case 'open-ws': openWorkspaceInBrowser(name); break;
    case 'remove-agent': removeAgent(name); break;
    case 'delete-agent-model': deleteAgentModel(name, model, baseUrl); break;
    case 'refresh-local-models': refreshLocalModels(); break;
    case 'install-local-model': installLocalModelFromInstallTab(); break;
    case 'remove-local-model': removeLocalModelFromInstallTab(model, baseUrl); break;
    case 'remove-all-local-models': removeAllLocalModelsFromInstallTab(); break;
    case 'reset-local-setup': resetNativeAgentsFromInstallTab(); break;
    case 'connect-workspace': showConnectWorkspace(name); break;
    case 'do-connect-workspace': doConnectWorkspace(name, slug); break;
    case 'show-create-workspace': showCreateWorkspace(name); break;
    case 'show-join-token': showJoinWithToken(name); break;
    case 'do-create-workspace': doCreateWorkspace(name); break;
    case 'do-join-token': doJoinWithToken(name); break;
    case 'do-add-agent': doAddAgent(); break;
    case 'save-config': saveConfig(type); break;
    case 'test-llm': testLLMConfig(type); break;
    case 'close-modal': closeModal(); break;
    case 'install-catalog': installCatalogItem(name, btn.dataset.installed === 'true'); break;
    case 'uninstall-catalog': uninstallCatalogItem(name); break;
    case 'open-external': window.api.openExternal(btn.dataset.url); break;
    // D23: Login flow
    case 'agent-login': agentLogin(type); break;
    // D24: Daemon toggle
    case 'toggle-daemon': toggleDaemon(); break;
  }
});

// ---- D23: Agent login flow ----

async function agentLogin(agentType) {
  const loginCommands = {
    claude: 'claude login',
    openclaw: 'openclaw login',
    codex: 'codex login',
    copilot: 'github-copilot login',
  };
  const cmd = loginCommands[agentType];
  if (!cmd) {
    showToast(`No login command for ${agentType}. Configure API key instead.`, 'info');
    openConfigureScreen(agentType);
    return;
  }
  showToast(`Opening ${agentType} login... Follow the prompts in the terminal.`, 'info');
  try {
    await window.api.openTerminal(cmd);
    showToast(`Login terminal opened. Complete login there, then return here.`, 'success');
  } catch (err) {
    showToast(`Failed to open terminal: ${err.message}`, 'error');
  }
}

// ---- D24: Daemon toggle ----

async function toggleDaemon() {
  const el = document.getElementById('daemon-status');
  const isRunning = el && el.textContent.includes('running');
  try {
    if (isRunning) {
      await window.api.stopAll();
      showToast('Daemon stopped', 'info');
    } else {
      await window.api.startAll();
      showToast('Daemon starting...', 'info');
    }
    setTimeout(() => refreshDashboard(), 2000);
  } catch (err) {
    showToast(`Error: ${err.message}`, 'error');
  }
}

// ---- Initial load ----

refreshDashboard();
renderActivity();

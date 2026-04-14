/**
 * Base adapter for NativeAgents workspace.
 *
 * Extracts the common connectivity logic shared by all adapters:
 * - Event cursor management and skip-existing-events on startup
 * - Heartbeat loop (30s)
 * - Adaptive poll loop with deduplication
 * - Control event polling (mode changes, stop)
 * - Per-channel task dispatch with queuing
 * - Auto-titling of new channels
 * - Graceful shutdown with disconnect
 *
 * Subclasses must implement _handleMessage(msg).
 *
 * Direct port of Python: src/nativeagents/adapters/base.py
 */

'use strict';

const { WorkspaceClient } = require('../workspace-client');
const { generateSessionTitle, SESSION_DEFAULT_RE } = require('./utils');

const DEFAULT_ENDPOINT = process.env.NATIVEAGENTS_ENDPOINT || 'http://127.0.0.1:8000';
const CONTROL_POLL_MS = Number.parseInt(process.env.NATIVEAGENTS_CONTROL_POLL_MS || '1000', 10);
const ACTIVE_POLL_MS = Number.parseInt(process.env.NATIVEAGENTS_ACTIVE_POLL_MS || '750', 10);
const IDLE_POLL_BASE_MS = Number.parseInt(process.env.NATIVEAGENTS_IDLE_POLL_BASE_MS || '1500', 10);
const IDLE_POLL_STEP_MS = Number.parseInt(process.env.NATIVEAGENTS_IDLE_POLL_STEP_MS || '750', 10);
const IDLE_POLL_MAX_MS = Number.parseInt(process.env.NATIVEAGENTS_IDLE_POLL_MAX_MS || '5000', 10);
const STOP_PATTERNS = new Set([
  'stop',
  'stop discussion',
  'stop discussing',
  'stop agents',
  'pause discussion',
  'halt discussion',
  'end discussion',
  'end session',
]);

class BaseAdapter {
  /**
   * @param {object} opts
   * @param {string} opts.workspaceId
   * @param {string} opts.channelName - default/initial channel
   * @param {string} opts.token
   * @param {string} opts.agentName
   * @param {string} [opts.endpoint]
   */
  constructor({ workspaceId, channelName, token, agentName, endpoint, agentEnv, agentType, workingDir }) {
    this.workspaceId = workspaceId;
    this.channelName = channelName;
    this.token = token;
    this.agentName = agentName;
    this.endpoint = endpoint || DEFAULT_ENDPOINT;
    this.agentEnv = agentEnv || process.env;
    this.agentType = agentType;
    this.workingDir = workingDir || undefined;
    this.client = new WorkspaceClient(this.endpoint);
    this._lastEventId = null;
    this._running = false;
    this._processedIds = new Set();
    this._titledSessions = new Set();
    this._mode = 'execute';
    this._lastControlId = null;
    // Per-channel task tracking for parallel execution
    this._channelBusy = new Set();
    this._channelQueues = {};
    this._stoppedChannels = new Set();
    this._log = (msg) => {
      const ts = new Date().toISOString();
      console.log(`${ts} INFO adapter: ${msg}`);
    };
  }

  // ------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------

  async run() {
    this._running = true;

    // Announce agent to workspace
    try {
      await this.client.joinNetwork(this.agentName, this.token, {
        network: this.workspaceId,
        agentType: this.agentType || 'agent',
        serverHost: require('os').hostname(),
        workingDir: this.workingDir || process.cwd(),
      });
      this._log(`Joined workspace ${this.workspaceId}`);
    } catch (e) {
      this._log(`Warning: join failed: ${e.message}`);
    }

    await this._skipExistingEvents();

    const heartbeatInterval = setInterval(() => this._heartbeat(), 30000);
    const controlInterval = setInterval(() => this._pollControl(), CONTROL_POLL_MS);

    try {
      // Send initial heartbeat
      try { await this._heartbeat(); } catch (e) {
        this._log(`Heartbeat failed (non-fatal): ${e.message}`);
      }
      this._log('Starting poll loop...');
      await this._pollLoop();
    } finally {
      this._running = false;
      clearInterval(heartbeatInterval);
      clearInterval(controlInterval);
      try {
        await this.client.disconnect(this.workspaceId, this.agentName, this.token);
      } catch {}
    }
  }

  stop() {
    this._running = false;
  }

  // ------------------------------------------------------------------
  // Event cursor / skip existing
  // ------------------------------------------------------------------

  async _skipExistingEvents() {
    try {
      while (true) {
        const { cursor } = await this.client.pollPending(
          this.workspaceId, this.agentName, this.token,
          { after: this._lastEventId, limit: 200 }
        );
        if (!cursor || cursor === this._lastEventId) break;
        this._lastEventId = cursor;
      }
      if (this._lastEventId) {
        this._log(`Skipped existing events, cursor at ${this._lastEventId}`);
      }
    } catch (e) {
      this._log(`Failed to skip existing events: ${e.message}`);
    }
  }

  // ------------------------------------------------------------------
  // Heartbeat
  // ------------------------------------------------------------------

  async _heartbeat() {
    try {
      await this.client.heartbeat(this.workspaceId, this.agentName, this.token);
    } catch (e) {
      this._log(`Heartbeat failed: ${e.message}`);
    }
  }

  // ------------------------------------------------------------------
  // Control polling
  // ------------------------------------------------------------------

  async _pollControl() {
    try {
      const events = await this.client.pollControl(
        this.workspaceId, this.agentName, this.token,
        { after: this._lastControlId }
      );
      for (const ev of events) {
        if (ev.id) this._lastControlId = ev.id;
        const payload = ev.payload || {};
        const action = payload.action;
        if (action === 'set_mode') {
          const newMode = payload.mode || 'execute';
          if ((newMode === 'execute' || newMode === 'plan') && newMode !== this._mode) {
            const oldMode = this._mode;
            this._mode = newMode;
            this._log(`Mode changed: ${oldMode} -> ${newMode}`);
          }
        } else {
          await this._onControlAction(action, payload);
        }
      }
    } catch {}
  }

  /**
   * Handle adapter-specific control actions. Override in subclasses.
   */
  async _onControlAction(action, payload) {
    if (action !== 'stop') return;

    const channel = this._extractControlChannel(payload);
    if (channel) {
      await this._stopChannelProcessing(channel);
      return;
    }

    const channels = new Set([
      ...this._channelBusy,
      ...Object.keys(this._channelQueues),
    ]);

    for (const activeChannel of channels) {
      await this._stopChannelProcessing(activeChannel);
    }
  }

  // ------------------------------------------------------------------
  // Poll loop
  // ------------------------------------------------------------------

  async _pollLoop() {
    let idleCount = 0;
    let pollCount = 0;

    while (this._running) {
      pollCount++;
      let messages, rawCursor;
      try {
        const result = await this.client.pollPending(
          this.workspaceId, this.agentName, this.token,
          { after: this._lastEventId }
        );
        messages = result.messages;
        rawCursor = result.cursor;
        if (pollCount <= 3 || pollCount % 20 === 0) {
          this._log(`Poll #${pollCount}: ${messages.length} messages, cursor=${rawCursor || 'none'}`);
        }
      } catch (e) {
        this._log(`Poll #${pollCount} failed: ${e.message}`);
        await this._sleep(5000);
        continue;
      }

      if (rawCursor) this._lastEventId = rawCursor;

      // Deduplicate
      const incoming = [];
      for (const msg of messages) {
        const msgId = msg.id || msg.messageId;
        if (msgId && this._processedIds.has(msgId)) continue;
        if (msg.messageType === 'status') continue;
        incoming.push(msg);
      }

      if (incoming.length > 0) {
        idleCount = 0;
        for (const msg of incoming) {
          const msgId = msg.id || msg.messageId;
          if (msgId) this._processedIds.add(msgId);
          await this._dispatchMessage(msg);
        }
        // Cap dedup set
        if (this._processedIds.size > 2000) {
          const arr = [...this._processedIds];
          this._processedIds.clear();
          for (const id of arr.slice(-1000)) this._processedIds.add(id);
        }
      } else {
        idleCount++;
      }

      // Adaptive polling: 2s active, up to 15s idle
      const delay = incoming.length > 0
        ? ACTIVE_POLL_MS
        : Math.min(IDLE_POLL_BASE_MS + idleCount * IDLE_POLL_STEP_MS, IDLE_POLL_MAX_MS);
      await this._sleep(delay);
    }
  }

  // ------------------------------------------------------------------
  // Channel dispatch
  // ------------------------------------------------------------------

  async _dispatchMessage(msg) {
    const channel = this._resolveChannel(msg);
    const content = typeof msg.content === 'string' ? msg.content.trim().toLowerCase() : '';

    if (msg.senderType === 'human' && STOP_PATTERNS.has(content)) {
      await this._stopChannelProcessing(channel);
      return;
    }

    if (msg.senderType === 'human' && this._stoppedChannels.has(channel)) {
      this._stoppedChannels.delete(channel);
      this._log(`Resuming channel ${channel} after new human message`);
    }

    if (this._stoppedChannels.has(channel)) {
      this._log(`Ignoring message for stopped channel ${channel}`);
      return;
    }

    if (this._channelBusy.has(channel)) {
      if (!this._channelQueues[channel]) this._channelQueues[channel] = [];
      this._channelQueues[channel].push(msg);
      try {
        await this.sendStatus(channel, 'message queued — will process after current task');
      } catch {}
      return;
    }

    // Run channel worker (don't await — parallel execution)
    this._channelWorker(channel, msg);
  }

  async _channelWorker(channel, msg) {
    this._channelBusy.add(channel);
    try {
      await this._handleMessage(msg);
    } catch (e) {
      this._log(`Error in channel worker for ${channel}: ${e.message}`);
      try { await this.sendError(channel, `Agent error: ${e.message}`); } catch {}
    }

    // Drain queue
    while (true) {
      if (this._stoppedChannels.has(channel)) {
        delete this._channelQueues[channel];
        break;
      }
      const queue = this._channelQueues[channel];
      if (!queue || queue.length === 0) break;
      const nextMsg = queue.shift();
      try {
        await this._handleMessage(nextMsg);
      } catch (e) {
        this._log(`Error processing queued message in ${channel}: ${e.message}`);
        try { await this.sendError(channel, `Agent error: ${e.message}`); } catch {}
      }
    }
    this._channelBusy.delete(channel);
  }

  // ------------------------------------------------------------------
  // Auto-title helper
  // ------------------------------------------------------------------

  async _autoTitleChannel(channel, content) {
    if (this._titledSessions.has(channel)) return;
    this._titledSessions.add(channel);
    const title = generateSessionTitle(content);
    if (!title) return;
    try {
      const info = await this.client.getSession(this.workspaceId, channel, this.token);
      if (!info.titleManuallySet && SESSION_DEFAULT_RE.test(info.title || '')) {
        await this.client.updateSession(
          this.workspaceId, channel, this.token,
          { title, autoTitle: true }
        );
        this._log(`Auto-titled channel: ${title}`);
      }
    } catch (e) {
      this._log(`Failed to auto-title channel: ${e.message}`);
    }
  }

  // ------------------------------------------------------------------
  // Message helpers
  // ------------------------------------------------------------------

  async sendStatus(channel, content) {
    try {
      await this.client.sendMessage(this.workspaceId, channel, this.token, content, {
        senderType: 'agent',
        senderName: this.agentName,
        messageType: 'status',
        metadata: { agent_mode: this._mode },
      });
    } catch {}
  }

  async sendThinking(channel, content) {
    try {
      await this.client.sendMessage(this.workspaceId, channel, this.token, content, {
        senderType: 'agent',
        senderName: this.agentName,
        messageType: 'thinking',
        metadata: { agent_mode: this._mode },
      });
    } catch {}
  }

  async sendResponse(channel, content, metadata) {
    await this.client.sendMessage(this.workspaceId, channel, this.token, content, {
      senderType: 'agent',
      senderName: this.agentName,
      metadata,
    });
  }

  async sendError(channel, error) {
    try {
      await this.client.sendMessage(this.workspaceId, channel, this.token, error, {
        senderType: 'agent',
        senderName: this.agentName,
      });
    } catch {}
  }

  // ------------------------------------------------------------------
  // Abstract
  // ------------------------------------------------------------------

  /**
   * Process a single incoming message. Must be implemented by subclasses.
   * @param {object} msg
   */
  async _handleMessage(_msg) {
    throw new Error('_handleMessage must be implemented by subclass');
  }

  // ------------------------------------------------------------------
  // Utility
  // ------------------------------------------------------------------

  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  _resolveChannel(msg) {
    let channel = this.channelName || 'general';
    if (msg.sessionId && !msg.sessionId.startsWith('nativeagents:') && !msg.sessionId.startsWith('agent:')) {
      channel = msg.sessionId;
    }
    return channel;
  }

  _extractControlChannel(payload = {}) {
    return payload.session_id || payload.sessionId || payload.channel || payload.channelName || null;
  }

  _isChannelStopped(channel) {
    return this._stoppedChannels.has(channel);
  }

  async _stopChannelProcessing(channel) {
    this._stoppedChannels.add(channel);
    delete this._channelQueues[channel];
    await this._abortChannelProcessing(channel);
    this._log(`Stopped channel ${channel}`);
  }

  async _abortChannelProcessing(_channel) {}
}

module.exports = BaseAdapter;

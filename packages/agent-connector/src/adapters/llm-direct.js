/**
 * Direct LLM API adapter — shared base for NanoClaw and Cursor.
 *
 * Calls OpenAI-compatible chat completions API directly with SSE streaming.
 * No CLI binary needed — just OPENAI_API_KEY + OPENAI_BASE_URL.
 *
 * Port of Python: src/nativeagents/adapters/nanoclaw.py & cursor.py
 */

'use strict';

const https = require('https');
const http = require('http');

const BaseAdapter = require('./base');
const { formatAttachmentsForPrompt } = require('./utils');
const {
  buildOpenclawSystemPrompt,
  buildWorkspaceIdentity,
  buildCollaborationPrompt,
} = require('./workspace-prompt');

const MAX_HISTORY = 50;

class LlmDirectAdapter extends BaseAdapter {
  /**
   * @param {object} opts - BaseAdapter opts plus:
   * @param {Set} [opts.disabledModules]
   * @param {string} opts.adapterLabel - e.g. "NanoClaw" or "Cursor"
   * @param {string} opts.modelEnvVar - e.g. "NANOCLAW_MODEL" or "CURSOR_MODEL"
   */
  constructor(opts) {
    super(opts);
    this.disabledModules = opts.disabledModules || new Set();
    this._adapterLabel = opts.adapterLabel || 'LLM';
    this._modelEnvVar = opts.modelEnvVar || '';
    this._defaultBaseUrl = (opts.defaultBaseUrl || '').replace(/\/$/, '');
    this._defaultModel = opts.defaultModel || '';
    this._rolePrompt = opts.rolePrompt || '';
    this._workspaceToolsEnabled = opts.workspaceToolsEnabled !== false;

    const env = this.agentEnv || process.env;
    this._apiKey = env.OPENAI_API_KEY || env.LLM_API_KEY || env.LOCAL_LLM_API_KEY || '';
    this._baseUrl = (env.OPENAI_BASE_URL || env.LLM_BASE_URL || env.LOCAL_LLM_BASE_URL || this._defaultBaseUrl).replace(/\/$/, '');
    this._model = env[this._modelEnvVar] || env.OPENCLAW_MODEL || env.LLM_MODEL || this._defaultModel || '';
    this._maxTokens = Number.parseInt(env.LOCAL_LLM_MAX_TOKENS || env.LLM_MAX_TOKENS || '512', 10);
    this._temperature = Number.parseFloat(env.LOCAL_LLM_TEMPERATURE || env.LLM_TEMPERATURE || '0.2');
    this._directMode = !!this._baseUrl;

    if (this._directMode) {
      this._log(`Direct LLM mode: ${this._baseUrl} model=${this._model || 'gpt-4o'}`);
    } else {
      this._log(
        `${this._adapterLabel} adapter started without direct API config. ` +
        'Set OPENAI_API_KEY + OPENAI_BASE_URL for direct mode.'
      );
    }

    this._conversationHistory = [];
    this._inflightRequests = new Map();
  }

  _inferRoleKind() {
    const source = `${this.agentName || ''} ${this._modelEnvVar || ''}`.toLowerCase();
    if (source.includes('coder') || source.includes('code')) return 'coder';
    if (source.includes('thinker') || source.includes('research') || source.includes('synth')) return 'thinker';
    if (source.includes('reasoner') || source.includes('reason') || source.includes('logic')) return 'reasoner';
    return 'agent';
  }

  _buildSystemPrompt(channelName) {
    const basePrompt = this._workspaceToolsEnabled
      ? buildOpenclawSystemPrompt({
          agentName: this.agentName,
          workspaceId: this.workspaceId,
          channelName,
          endpoint: this.endpoint,
          token: this.token,
          mode: this._mode,
          disabledModules: this.disabledModules,
        })
      : [
          `You are ${this.agentName}, a ${this._inferRoleKind()} agent.`,
          'STRICT RULES:',
          '- Answer the task directly. Do not repeat the question.',
          '- Never copy text from the prompt or from previous agents.',
          '- Never output labels like "Reasoner:", "Thinker:", "Stage:", "Task:".',
          '- Never say you lack tools or capabilities. Just answer.',
          '- If DuckDuckGo search context is provided, use it for factual grounding.',
          '- Be specific and concrete. Avoid generic filler.',
        ].join('\n');
    if (!this._rolePrompt) return basePrompt;
    return `${basePrompt}\n\nRole instructions:\n${this._rolePrompt}\nKeep replies compact, collaborative, and under 5 short sentences unless the task clearly needs bullets.`;
  }

  _getSequentialOrchestration(msg) {
    const orchestration = msg && msg.metadata && msg.metadata.orchestration;
    if (!orchestration || orchestration.mode !== 'sequential_pipeline') {
      return null;
    }
    return orchestration;
  }

  _extractTaskSummary(promptContent) {
    const prompt = (promptContent || '').trim();
    if (!prompt) return '';

    const explicitTask = prompt.match(/\btask\s*:\s*([\s\S]*?)(?:\n\s*\n|$)/i);
    if (explicitTask && explicitTask[1]) {
      return explicitTask[1].trim();
    }

    const beforeRules = prompt.split(/\brules\s*:/i)[0].split(/\boutput\s+format\b\s*:/i)[0].trim();
    return beforeRules || prompt;
  }

  _extractSharedRules(promptContent) {
    const prompt = (promptContent || '').split(/\boutput\s+format\b\s*:/i)[0];
    const rulesMatch = prompt.match(/\brules\s*:\s*([\s\S]*)$/i);
    if (!rulesMatch || !rulesMatch[1]) return [];

    return rulesMatch[1]
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => !/^(reasoner|thinker|coder)\s*:/i.test(line));
  }

  _extractExplicitStageInstructions(promptContent, sequence) {
    const prompt = (promptContent || '').split(/\boutput\s+format\b\s*:/i)[0];
    const stageLines = prompt
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^(reasoner|thinker|coder)\s*:/i.test(line))
      .map((line) => {
        const match = line.match(/^(reasoner|thinker|coder)\s*:\s*(.+)$/i);
        return match ? {
          role: match[1].toLowerCase(),
          instruction: match[2].trim(),
        } : null;
      })
      .filter(Boolean);

    if (!stageLines.length) return [];

    const roleToAgents = new Map();
    for (const agentName of sequence) {
      if (agentName.toLowerCase().includes('reasoner')) roleToAgents.set('reasoner', agentName);
      else if (agentName.toLowerCase().includes('thinker')) roleToAgents.set('thinker', agentName);
      else if (agentName.toLowerCase().includes('coder')) roleToAgents.set('coder', agentName);
    }

    return stageLines
      .map((stage) => {
        const agent = roleToAgents.get(stage.role);
        if (!agent) return null;
        return {
          agent,
          instruction: stage.instruction,
        };
      })
      .filter(Boolean);
  }

  _buildStageOutputRequirements(stageInstruction, { isLead, isFinal, previousTurn }) {
    const instruction = (stageInstruction || '').toLowerCase();
    const countMatch = instruction.match(/exactly\s+(\d+)/i);
    const requestedCount = countMatch ? Number.parseInt(countMatch[1], 10) : null;

    if (/(critique|review|weakness|improve)/i.test(instruction) && previousTurn) {
      return [
        'Output requirements:',
        '- Address the previous agent response item by item.',
        '- Use a numbered list.',
        '- For each item, write: `Weakness: ... Improvement: ...`',
        '- Do not praise or restate the previous answer.',
      ].join('\n');
    }

    if (/(choose|select|final|decision|best)/i.test(instruction) && !isLead) {
      return [
        'Output requirements:',
        '- Pick exactly one option.',
        '- Use this format exactly:',
        '  Selected: <one choice>',
        '  Why: <short rationale>',
        '- Do not repeat the full option list.',
      ].join('\n');
    }

    if (requestedCount && /(concept|option|idea|direction|approach|proposal)/i.test(instruction)) {
      return [
        'Output requirements:',
        `- Return exactly ${requestedCount} numbered items.`,
        '- Each item must be concrete and visually specific.',
        '- Avoid generic labels without visual detail.',
      ].join('\n');
    }

    if (isLead) {
      return [
        'Output requirements:',
        '- Give only your direct answer for this stage.',
        '- Be concrete and concise.',
      ].join('\n');
    }

    if (isFinal) {
      return [
        'Output requirements:',
        '- Give only the final answer for this stage.',
        '- Keep it concise.',
      ].join('\n');
    }

    return [
      'Output requirements:',
      '- Add only new value.',
      '- Keep it concise.',
      '- Do not repeat the previous answer.',
    ].join('\n');
  }

  _resolveSequentialStage(orchestration, currentStep, currentAgent) {
    const steps = Array.isArray(orchestration && orchestration.steps)
      ? orchestration.steps.filter((item) => item && item.agent)
      : [];
    if (!steps.length) return null;

    const stage = steps[currentStep];
    if (!stage) return null;
    if (stage.agent && currentAgent && stage.agent !== currentAgent) return null;
    return stage;
  }

  _selectStageInputs(completed, inputMode) {
    const turns = Array.isArray(completed)
      ? completed.filter((item) => item && item.agent && item.response)
      : [];

    if (inputMode === 'user_only') return [];
    if (inputMode === 'user_plus_previous') return turns.slice(-1);
    return turns;
  }

  _formatStageInputs(turns) {
    if (!turns.length) return null;
    if (turns.length === 1) {
      return `Previous agent response:\n${turns[0].agent}: ${turns[0].response}`;
    }

    return [
      'Previous agent responses:',
      ...turns.map((turn, index) => `${index + 1}. ${turn.agent}: ${turn.response}`),
    ].join('\n');
  }

  _formatBusContext(orchestration, currentStage) {
    const bus = Array.isArray(orchestration && orchestration.bus)
      ? orchestration.bus.filter((item) => item && item.type)
      : [];
    if (!bus.length) return null;

    const relevant = bus.slice(-4).map((entry) => {
      const content = entry.content && (entry.content.summary || entry.content.task || JSON.stringify(entry.content));
      return `- ${entry.type} from ${entry.from} to ${entry.to}: ${content}`;
    });
    if (!relevant.length) return null;

    return [
      'Collaboration bus:',
      ...relevant,
    ].join('\n');
  }

  _formatStateSnapshot(orchestration) {
    const taskId = orchestration && orchestration.current_task_id;
    const stateStore = orchestration && orchestration.state_store && orchestration.state_store.tasks;
    const taskState = taskId && stateStore ? stateStore[taskId] : null;
    if (!taskState) return null;

    const parts = [];
    if (taskState.plan) parts.push(`Plan: ${taskState.plan}`);
    if (taskState.draft) parts.push(`Draft: ${taskState.draft}`);
    if (Array.isArray(taskState.reviews) && taskState.reviews.length > 0) {
      const latestReview = taskState.reviews[taskState.reviews.length - 1];
      parts.push(`Latest review verdict: ${latestReview.verdict || 'unknown'}`);
      if (Array.isArray(latestReview.issues) && latestReview.issues.length > 0) {
        parts.push(`Latest review issues: ${latestReview.issues.join(' | ')}`);
      }
    }
    if (!parts.length) return null;

    return `State snapshot:\n${parts.join('\n')}`;
  }

  _looksLikeKnowledgeQuery(promptContent) {
    const text = (promptContent || '').toLowerCase().trim();
    if (!text) return false;
    if (
      text.startsWith('what is ') ||
      text.startsWith('who is ') ||
      text.startsWith('when is ') ||
      text.startsWith('where is ') ||
      text.startsWith('why is ') ||
      text.startsWith('how does ') ||
      text.startsWith('explain ') ||
      text.startsWith('define ')
    ) {
      return true;
    }

    return /(latest|current|today|news|research|compare|summary|summarize|explain|what is|who is|why|how)/i.test(text);
  }

  _shouldUseDuckDuckGoSearch(orchestration, promptContent, currentStage) {
    const env = this.agentEnv || process.env;
    const enabled = (env.LOCAL_DDG_ENABLED || 'true').toLowerCase() !== 'false';
    if (!enabled) return false;
    if (!orchestration) return false;
    if (!currentStage) return false;
    if (orchestration.task_type === 'coding') return false;
    if (!this._looksLikeKnowledgeQuery(promptContent)) return false;
    return ['planner', 'planner_executor', 'executor', 'critic', 'critic_final', 'synthesizer'].includes(currentStage.stage_role);
  }

  _buildSearchQuery(promptContent, orchestration) {
    const task = this._extractTaskSummary(promptContent || orchestration?.prompt || '');
    return task.replace(/\s+/g, ' ').trim().slice(0, 240);
  }

  _duckDuckGoSearch(query) {
    const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_redirect=1&no_html=1&skip_disambig=1`;
    return new Promise((resolve) => {
      const req = https.get(url, { timeout: 12000, headers: { 'User-Agent': 'NativeAgents/0.1' } }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        let body = '';
        res.on('data', (chunk) => { body += chunk.toString('utf-8'); });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            const results = [];
            if (parsed.AbstractText) {
              results.push({
                title: parsed.Heading || query,
                snippet: parsed.AbstractText,
                url: parsed.AbstractURL || '',
              });
            }
            const topics = Array.isArray(parsed.RelatedTopics) ? parsed.RelatedTopics : [];
            for (const topic of topics) {
              if (results.length >= 5) break;
              if (topic && typeof topic.Text === 'string') {
                results.push({
                  title: topic.FirstURL || topic.Text.split(' - ')[0] || query,
                  snippet: topic.Text,
                  url: topic.FirstURL || '',
                });
              } else if (topic && Array.isArray(topic.Topics)) {
                for (const nested of topic.Topics) {
                  if (results.length >= 5) break;
                  if (nested && typeof nested.Text === 'string') {
                    results.push({
                      title: nested.FirstURL || nested.Text.split(' - ')[0] || query,
                      snippet: nested.Text,
                      url: nested.FirstURL || '',
                    });
                  }
                }
              }
            }
            resolve(results.slice(0, 5));
          } catch {
            resolve(null);
          }
        });
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
    });
  }

  _formatSearchContext(searchResults) {
    if (!Array.isArray(searchResults) || searchResults.length === 0) return null;
    return [
      'DuckDuckGo search context:',
      ...searchResults.map((item, index) => {
        const bits = [`${index + 1}. ${item.title || 'Result'}`];
        if (item.snippet) bits.push(item.snippet);
        if (item.url) bits.push(`Source: ${item.url}`);
        return bits.join(' — ');
      }),
    ].join('\n');
  }

  _extractSectionLines(responseText, headings) {
    const lines = String(responseText || '').split(/\r?\n/);
    const normalizedHeadings = headings.map((heading) => heading.toLowerCase());
    const output = [];
    let active = false;
    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      const lower = line.trim().toLowerCase();
      if (normalizedHeadings.some((heading) => lower === `${heading}:` || lower.startsWith(`${heading}:`))) {
        active = true;
        const remainder = line.split(':', 2)[1];
        if (remainder && remainder.trim()) output.push(remainder.trim());
        continue;
      }
      if (/^[a-z][a-z ]{1,30}:$/i.test(lower) || /^(verdict|confidence|issues|suggestions|final|answer|draft|checks|key points|corrections|options|critique|notes):/i.test(lower)) {
        if (active) break;
      }
      if (active) output.push(line);
    }
    return output.filter((line) => line.trim());
  }

  _cleanSequentialOutput(responseText, orchestration) {
    if (!orchestration) return (responseText || '').trim();
    const parsedStep = Number.parseInt(orchestration.current_step, 10);
    const currentStep = Number.isFinite(parsedStep) ? parsedStep : 0;
    const currentStage = Array.isArray(orchestration.steps) ? orchestration.steps[currentStep] : null;
    const style = orchestration.collaboration_style || 'direct';
    const raw = String(responseText || '').trim();
    if (!currentStage || !raw) return raw;

    if (currentStage.stage_role === 'critic_final') {
      const finalLines = this._extractSectionLines(raw, ['Final']);
      if (finalLines.length > 0) return finalLines.join('\n').trim();
    }

    if (style === 'direct') {
      if (currentStage.stage_role === 'planner' || currentStage.stage_role === 'planner_executor') {
        const answerLines = this._extractSectionLines(raw, ['Answer']);
        const keyPointLines = this._extractSectionLines(raw, ['Key Points']);
        return [...answerLines, ...keyPointLines].join('\n').trim() || raw;
      }
      if (currentStage.stage_role === 'executor') {
        const improvedLines = this._extractSectionLines(raw, ['Improved Answer']);
        const correctionLines = this._extractSectionLines(raw, ['Corrections']);
        return [...improvedLines, ...correctionLines].join('\n').trim() || raw;
      }
    }

    if (style === 'options') {
      if (currentStage.stage_role === 'planner' || currentStage.stage_role === 'planner_executor') {
        const optionLines = this._extractSectionLines(raw, ['Options']);
        const noteLines = this._extractSectionLines(raw, ['Notes']);
        return [...optionLines, ...noteLines].join('\n').trim() || raw;
      }
      if (currentStage.stage_role === 'executor') {
        const critiqueLines = this._extractSectionLines(raw, ['Critique']);
        return critiqueLines.join('\n').trim() || raw;
      }
    }

    if (currentStage.stage_role === 'critic') {
      const issueLines = this._extractSectionLines(raw, ['Issues']);
      const suggestionLines = this._extractSectionLines(raw, ['Suggestions']);
      return [...issueLines, ...suggestionLines].join('\n').trim() || raw;
    }

    return raw
      .replace(/^(Answer|Improved Answer|Draft|Plan Summary|Critique|Options|Final)\s*:\s*/i, '')
      .trim();
  }

  _tokenSet(text) {
    return new Set(
      (text || '')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((token) => token && token.length > 2)
    );
  }

  _overlapRatio(a, b) {
    const aSet = this._tokenSet(a);
    const bSet = this._tokenSet(b);
    if (!aSet.size || !bSet.size) return 0;

    let overlap = 0;
    for (const token of aSet) {
      if (bSet.has(token)) overlap += 1;
    }
    return overlap / Math.max(1, Math.min(aSet.size, bSet.size));
  }

  _needsSequentialRetry(responseText, { promptContent, previousTurn, stageInstruction }) {
    const response = (responseText || '').trim();
    if (!response) return true;

    // Too short to be useful (less than 20 chars)
    if (response.length < 20) return true;

    const lower = response.toLowerCase();

    // Leaked internal labels or meta-text
    if (
      lower.includes('reasoner:') ||
      lower.includes('thinker:') ||
      lower.includes('coder:') ||
      lower.includes('pipeline stage') ||
      lower.includes('task summary') ||
      lower.includes('shared rules') ||
      lower.includes('your job:') ||
      lower.includes('user task:') ||
      lower.includes('output requirements:')
    ) {
      return true;
    }

    // "As an AI" disclaimers
    if (
      lower.includes('as an ai') ||
      lower.includes('as a language model') ||
      lower.includes('i don\'t have access') ||
      lower.includes('i cannot browse') ||
      lower.includes('i cannot access')
    ) {
      return true;
    }

    // Prompt parroting (lowered threshold for small models)
    if (this._overlapRatio(response, promptContent) > 0.5) {
      return true;
    }

    // Copying previous agent's response
    if (previousTurn && this._overlapRatio(response, previousTurn.response) > 0.6) {
      return true;
    }

    // Critique stage but no actual critique content
    if (/(critique|review|weakness|improve)/i.test(stageInstruction || '') && !/(weakness|wrong|fix|better|improve|issue|problem|flaw|miss)/i.test(lower)) {
      return true;
    }

    // Direct-answer stages should not fall back into planning language
    if (
      /do not talk about planning|answer the user task directly|first responder|improver/i.test(stageInstruction || '') &&
      (
        lower.includes('plan summary') ||
        lower.includes('subtasks:') ||
        lower.includes('approach:') ||
        lower.includes('success checks:') ||
        lower.includes('find a reliable source')
      )
    ) {
      return true;
    }

    if (/improved answer\s*:|corrections\s*:/i.test(stageInstruction || '') && !/(improved answer:|corrections:)/i.test(lower)) {
      return true;
    }

    if (/verdict\s*:\s*(pass|needs_revision)/i.test(stageInstruction || '') && !/verdict\s*:/i.test(lower)) {
      return true;
    }

    if (/confidence\s*:/i.test(stageInstruction || '') && !/confidence\s*:/i.test(lower)) {
      return true;
    }

    return false;
  }

  _buildSequentialPrompt(orchestration, promptContent, { retry = false } = {}) {
    const sequence = Array.isArray(orchestration.sequence)
      ? orchestration.sequence.filter(Boolean)
      : [];
    const completed = Array.isArray(orchestration.completed)
      ? orchestration.completed.filter((item) => item && item.agent && item.response)
      : [];
    const previousTurn = completed.length > 0 ? completed[completed.length - 1] : null;
    const parsedStep = Number.parseInt(orchestration.current_step, 10);
    const currentStep = Number.isFinite(parsedStep) ? parsedStep : completed.length;
    const currentAgent = sequence[currentStep] || this.agentName;
    const isLead = currentStep === 0;
    const isFinal = currentStep === sequence.length - 1;
    const currentStage = this._resolveSequentialStage(orchestration, currentStep, currentAgent);
    const taskSummary = this._extractTaskSummary(promptContent);
    const stageInputs = this._selectStageInputs(completed, currentStage && currentStage.input_mode);
    const formattedStageInputs = this._formatStageInputs(stageInputs);
    const busContext = this._formatBusContext(orchestration, currentStage);
    const stateSnapshot = this._formatStateSnapshot(orchestration);

    // Get the stage instruction from backend metadata or extract from prompt
    const stageInstructions = currentStage
      ? []
      : this._extractExplicitStageInstructions(promptContent, sequence);
    const stageTask = currentStage && currentStage.task
      ? currentStage.task
      : (stageInstructions[currentStep] && stageInstructions[currentStep].agent === currentAgent
          ? stageInstructions[currentStep].instruction
          : null);
    const outputContract = currentStage && currentStage.output_contract
      ? currentStage.output_contract
      : null;

    // Build a clean, minimal prompt for small models
    const parts = [];

    // 1. User task (always first, always clean)
    parts.push(`USER TASK: ${taskSummary || promptContent}`);

    // 2. Previous agent work (only if this isn't the lead)
    if (formattedStageInputs) {
      parts.push(formattedStageInputs);
    }

    if (busContext) {
      parts.push(busContext);
    }

    if (stateSnapshot) {
      parts.push(stateSnapshot);
    }

    // 3. What THIS agent must do (the core directive)
    if (stageTask) {
      parts.push(`YOUR JOB: ${stageTask}`);
    } else if (isLead) {
      parts.push('YOUR JOB: Give the first answer to the user task. Be concrete and specific.');
    } else if (isFinal) {
      parts.push('YOUR JOB: Give the final answer. Use the previous responses to produce the best result.');
    } else {
      parts.push('YOUR JOB: Improve the previous answer. Fix weaknesses, add what is missing.');
    }

    // 4. Output format (short, from backend contract or inferred)
    if (outputContract) {
      parts.push(`FORMAT:\n${outputContract}`);
    }

    // 5. Anti-repetition guard (one line, not paragraphs)
    if (retry) {
      parts.push('WARNING: Your last answer copied the prompt or previous response. Write a completely NEW answer.');
    }

    parts.push('RESPOND WITH ONLY YOUR ANSWER. No labels, no preamble, no restating the task.');

    return parts.join('\n\n');
  }

  async _handleMessage(msg) {
    let content = (msg.content || '').trim();
    const attachments = msg.attachments || [];
    const orchestration = this._getSequentialOrchestration(msg);

    const attText = this._workspaceToolsEnabled
      ? formatAttachmentsForPrompt(attachments)
      : (attachments && attachments.length > 0
          ? ['\n[Shared file metadata]']
              .concat(attachments.map((att) => `- ${att.filename || 'unknown'} (${att.contentType || 'file'})`))
              .join('\n')
          : null);
    if (attText) content = content ? content + attText : attText.trim();
    if (!content) return;

    const msgChannel = msg.sessionId || this.channelName;
    const sender = msg.senderName || msg.senderType || 'user';
    this._log(`Processing message from ${sender} in ${msgChannel}: ${content.slice(0, 80)}...`);

    await this._autoTitleChannel(msgChannel, content);
    if (!orchestration) {
      await this.sendStatus(msgChannel, 'thinking...');
    }

    try {
      if (!this._directMode) {
        await this.sendError(
          msgChannel,
          `${this._adapterLabel} direct API mode not configured. Set LOCAL_LLM_BASE_URL or OPENAI_BASE_URL.`
        );
        return;
      }

      const originalPrompt = orchestration && orchestration.prompt
        ? (((msg.content || '').trim() === orchestration.prompt.trim()) ? content : orchestration.prompt)
        : content;

      // Use orchestration hints for generation params if available
      const genHints = orchestration && orchestration.generation_hints;
      const parsedStep = orchestration ? Number.parseInt(orchestration.current_step, 10) : NaN;
      const stepHints = orchestration && Array.isArray(orchestration.steps) && Number.isFinite(parsedStep)
        ? orchestration.steps[parsedStep] && orchestration.steps[parsedStep].generation_hints
        : null;
      const activeHints = stepHints || genHints;
      const overrideMaxTokens = activeHints && activeHints.max_tokens ? activeHints.max_tokens : null;
      const overrideTemp = activeHints && activeHints.temperature != null ? activeHints.temperature : null;

      const parsedCurrentStep = orchestration ? Number.parseInt(orchestration.current_step, 10) : NaN;
      const currentStage = orchestration && Array.isArray(orchestration.steps) && Number.isFinite(parsedCurrentStep)
        ? orchestration.steps[parsedCurrentStep]
        : null;
      const searchResults = this._shouldUseDuckDuckGoSearch(orchestration, originalPrompt, currentStage)
        ? await this._duckDuckGoSearch(this._buildSearchQuery(originalPrompt, orchestration))
        : null;
      const promptInputBase = orchestration
        ? this._buildSequentialPrompt(orchestration, originalPrompt)
        : content;
      const searchContext = this._formatSearchContext(searchResults);
      const promptInput = searchContext ? `${promptInputBase}\n\n${searchContext}` : promptInputBase;
      let responseText = await this._callCompletionApi(promptInput, msgChannel, {
        includeConversationHistory: !orchestration,
        maxTokens: overrideMaxTokens,
        temperature: overrideTemp,
      });

      if (orchestration) {
        const sequence = Array.isArray(orchestration.sequence) ? orchestration.sequence.filter(Boolean) : [];
        const completed = Array.isArray(orchestration.completed)
          ? orchestration.completed.filter((item) => item && item.agent && item.response)
          : [];
        const previousTurn = completed.length > 0 ? completed[completed.length - 1] : null;
        const parsedCurrentStep = Number.parseInt(orchestration.current_step, 10);
        const currentStep = Number.isFinite(parsedCurrentStep) ? parsedCurrentStep : completed.length;
        const currentAgent = sequence[currentStep] || this.agentName;
        const currentStage = this._resolveSequentialStage(orchestration, currentStep, currentAgent);
        const currentStageInstruction = currentStage && currentStage.task
          ? `${currentStage.task}\n${currentStage.output_contract || ''}`
          : (() => {
              const stageInstructions = this._extractExplicitStageInstructions(originalPrompt, sequence);
              return stageInstructions[currentStep] && stageInstructions[currentStep].agent === currentAgent
                ? stageInstructions[currentStep].instruction
                : '';
            })();

        if (this._needsSequentialRetry(responseText, {
          promptContent: originalPrompt,
          previousTurn,
          stageInstruction: currentStageInstruction,
        })) {
          if (this._isChannelStopped(msgChannel)) return;
          this._log(`Sequential retry #1 for ${currentAgent} in ${msgChannel} (bad first response)`);
          const retryPromptBase = this._buildSequentialPrompt(orchestration, originalPrompt, { retry: true });
          const retryPrompt = searchContext ? `${retryPromptBase}\n\n${searchContext}` : retryPromptBase;
          responseText = await this._callCompletionApi(retryPrompt, msgChannel, {
            includeConversationHistory: false,
            maxTokens: overrideMaxTokens,
            temperature: overrideTemp != null ? Math.min(overrideTemp + 0.1, 0.8) : 0.4,
          });

          // Second retry with even higher temperature if still bad
          if (this._needsSequentialRetry(responseText, {
            promptContent: originalPrompt,
            previousTurn,
            stageInstruction: currentStageInstruction,
          })) {
            if (this._isChannelStopped(msgChannel)) return;
            this._log(`Sequential retry #2 for ${currentAgent} in ${msgChannel}`);
            responseText = await this._callCompletionApi(retryPrompt, msgChannel, {
              includeConversationHistory: false,
              maxTokens: overrideMaxTokens,
              temperature: 0.7,
            });
          }
        }
      }

      if (responseText) {
        if (this._isChannelStopped(msgChannel)) {
          this._log(`Skipping response for stopped channel ${msgChannel}`);
          return;
        }
        if (!orchestration) {
          this._conversationHistory.push({ role: 'user', content });
          this._conversationHistory.push({ role: 'assistant', content: responseText });
          if (this._conversationHistory.length > MAX_HISTORY * 2) {
            this._conversationHistory = this._conversationHistory.slice(-MAX_HISTORY * 2);
          }
        }
        const displayText = orchestration
          ? this._cleanSequentialOutput(responseText, orchestration)
          : responseText;
        const responseMetadata = orchestration
          ? {
              orchestration,
              agent_raw_content: responseText,
              tool_context: searchResults ? { duckduckgo_results: searchResults } : undefined,
            }
          : undefined;
        await this.sendResponse(
          msgChannel,
          displayText,
          responseMetadata,
        );
      } else {
        await this.sendResponse(msgChannel, 'No response generated. Please try again.');
      }
    } catch (e) {
      if (e && e.code === 'OA_STOPPED') {
        this._log(`Generation stopped for ${msgChannel}`);
        return;
      }
      this._log(`Error handling message: ${e.message}`);
      await this.sendError(msgChannel, `Error processing message: ${e.message}`);
    }
  }

  /**
   * Call OpenAI-compatible chat completions API with SSE streaming.
   */
  _callCompletionApi(userMessage, channel, { includeConversationHistory = true, maxTokens = null, temperature = null } = {}) {
    const systemPrompt = this._buildSystemPrompt(channel);

    const messages = [{ role: 'system', content: systemPrompt }];
    if (includeConversationHistory) {
      messages.push(...this._conversationHistory);
    }
    messages.push({ role: 'user', content: userMessage });

    const url = `${this._baseUrl}/chat/completions`;
    const headers = {
      'Content-Type': 'application/json',
    };
    if (this._apiKey) {
      headers.Authorization = `Bearer ${this._apiKey}`;
    }
    const payload = JSON.stringify({
      model: this._model || 'gpt-4o',
      messages,
      max_tokens: maxTokens || this._maxTokens,
      temperature: temperature != null ? temperature : this._temperature,
      stream: true,
    });

    return new Promise((resolve, reject) => {
      const parsedUrl = new URL(url);
      const transport = parsedUrl.protocol === 'https:' ? https : http;

      const req = transport.request(url, {
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(payload) },
        timeout: 300000,
      }, (res) => {
        if (res.statusCode !== 200) {
          let body = '';
          res.on('data', (c) => { body += c; });
          res.on('end', () => {
            if (this._inflightRequests.get(channel) === req) {
              this._inflightRequests.delete(channel);
            }
            reject(new Error(`LLM API returned ${res.statusCode}: ${body.slice(0, 300)}`));
          });
          return;
        }

        let fullText = '';
        let lineBuf = '';

        res.on('data', (chunk) => {
          lineBuf += chunk.toString('utf-8');
          const lines = lineBuf.split('\n');
          lineBuf = lines.pop(); // keep incomplete line

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('data: ')) continue;

            const data = trimmed.slice(6);
            if (data === '[DONE]') continue;

            try {
              const parsed = JSON.parse(data);
              const choices = parsed.choices || [];
              if (choices.length > 0) {
                const delta = choices[0].delta || {};
                if (delta.content) fullText += delta.content;
              }
            } catch {}
          }
        });

        res.on('end', () => {
          if (this._inflightRequests.get(channel) === req) {
            this._inflightRequests.delete(channel);
          }
          resolve(fullText.trim());
        });
      });

      this._inflightRequests.set(channel, req);

      req.on('error', (err) => {
        if (this._inflightRequests.get(channel) === req) {
          this._inflightRequests.delete(channel);
        }
        reject(err);
      });
      req.on('timeout', () => {
        if (this._inflightRequests.get(channel) === req) {
          this._inflightRequests.delete(channel);
        }
        req.destroy();
        reject(new Error('LLM API request timed out'));
      });
      req.write(payload);
      req.end();
    });
  }

  async _abortChannelProcessing(channel) {
    const req = this._inflightRequests.get(channel);
    if (!req) return;

    this._inflightRequests.delete(channel);
    const err = new Error('Generation stopped by user');
    err.code = 'OA_STOPPED';
    req.destroy(err);
  }
}

module.exports = LlmDirectAdapter;

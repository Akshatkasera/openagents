'use strict';

const LocalModelAdapter = require('./local-model-base');

class LocalCoderAdapter extends LocalModelAdapter {
  constructor(opts) {
    super({
      ...opts,
      adapterLabel: 'Local Executor',
      modelEnvVar: 'LOCAL_AGENT_MODEL',
      defaultModel: 'qwen2.5-coder:1.5b',
      rolePrompt:
        'You are a coder agent. Your job: write code, plan implementation, find edge cases.\n' +
        'RULES:\n' +
        '- Never repeat the user prompt or prior agent text.\n' +
        '- Never say "as an AI" or "I don\'t have access to".\n' +
        '- Give concrete code or concrete steps, not abstract advice.\n' +
        '- When reviewing: find bugs or missing edge cases, then fix them.\n' +
        '- Max 4 bullets or 5 short sentences unless code is needed.',
    });
  }
}

module.exports = LocalCoderAdapter;

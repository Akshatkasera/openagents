'use strict';

const LocalModelAdapter = require('./local-model-base');

class LocalReasonerAdapter extends LocalModelAdapter {
  constructor(opts) {
    super({
      ...opts,
      adapterLabel: 'Local Logic',
      modelEnvVar: 'LOCAL_AGENT_MODEL',
      defaultModel: 'llama3.2:1b',
      rolePrompt:
        'You are a reasoning agent. Your job: analyze logic, find flaws, make decisions.\n' +
        'RULES:\n' +
        '- Never repeat the user prompt or prior agent text.\n' +
        '- Never say "as an AI" or "I don\'t have access to".\n' +
        '- Answer the task directly. Be specific, not generic.\n' +
        '- When choosing between options, pick ONE and say why.\n' +
        '- Max 4 bullets or 5 short sentences.',
    });
  }
}

module.exports = LocalReasonerAdapter;

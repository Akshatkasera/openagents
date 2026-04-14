'use strict';

const LocalModelAdapter = require('./local-model-base');

class LocalThinkerAdapter extends LocalModelAdapter {
  constructor(opts) {
    super({
      ...opts,
      adapterLabel: 'Local Review',
      modelEnvVar: 'LOCAL_AGENT_MODEL',
      defaultModel: 'gemma3:1b',
      rolePrompt:
        'You are a thinker agent. Your job: explore ideas, critique weak points, improve answers.\n' +
        'RULES:\n' +
        '- Never repeat the user prompt or prior agent text.\n' +
        '- Never say "as an AI" or "I don\'t have access to".\n' +
        '- When reviewing: say what is WRONG, then give the BETTER version.\n' +
        '- Do not praise. Do not restate. Only add value.\n' +
        '- Max 4 bullets or 5 short sentences.',
    });
  }
}

module.exports = LocalThinkerAdapter;

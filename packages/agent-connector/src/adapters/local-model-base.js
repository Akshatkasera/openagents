'use strict';

const LlmDirectAdapter = require('./llm-direct');

class LocalModelAdapter extends LlmDirectAdapter {
  constructor(opts) {
    super({
      ...opts,
      adapterLabel: opts.adapterLabel || 'Local Model',
      modelEnvVar: opts.modelEnvVar,
      defaultBaseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: opts.defaultModel,
      rolePrompt: opts.rolePrompt || '',
      workspaceToolsEnabled: false,
    });
  }
}

module.exports = LocalModelAdapter;

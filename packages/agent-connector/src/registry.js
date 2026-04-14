'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Default support status — install only.
 */
const DEFAULT_SUPPORT = { install: true, workspace: false, collaboration: false };

/**
 * Sort catalog: featured entries first (by order), then the rest alphabetically.
 * Also ensures every entry has a support field.
 */
function _sortCatalog(catalog) {
  for (const entry of catalog) {
    if (!entry.support) entry.support = { ...DEFAULT_SUPPORT };
  }
  return catalog.sort((a, b) => {
    const af = a.featured ? 1 : 0;
    const bf = b.featured ? 1 : 0;
    if (af !== bf) return bf - af; // featured first
    if (af && bf) return (a.order || 999) - (b.order || 999); // by order within featured
    return (a.label || a.name).localeCompare(b.label || b.name); // alphabetical for the rest
  });
}

/**
 * Agent registry — bundled local-model catalog only.
 */
class Registry {
  constructor(configDir, registryUrl) {
    this.configDir = configDir;
    this.registryUrl = registryUrl || null;
    this._catalog = null; // in-memory cache
  }

  /**
   * Get the full agent catalog. Tries remote, then cache, then bundled.
   * @returns {Promise<object[]>}
   */
  async getCatalog() {
    if (this._catalog) return this._catalog;
    this._catalog = _sortCatalog(this._loadBundled());
    return this._catalog;
  }

  /**
   * Get catalog synchronously (cache or bundled only, no network).
   */
  getCatalogSync() {
    if (this._catalog) return this._catalog;
    this._catalog = _sortCatalog(this._loadBundled());
    return this._catalog;
  }

  /**
   * Merge bundled env_config/resolve_env/install into catalog entries.
   * Remote/cached entries may lack these fields.
   */
  _mergeBundled(catalog) {
    const bundled = this._loadBundled();
    for (const entry of catalog) {
      const b = bundled.find(x => x.name === entry.name);
      if (b) {
        if ((!entry.env_config || entry.env_config.length === 0) && b.env_config && b.env_config.length > 0) entry.env_config = b.env_config;
        if (!entry.resolve_env && b.resolve_env) entry.resolve_env = b.resolve_env;
        if (!entry.install && b.install) entry.install = b.install;
        if (!entry.check_ready && b.check_ready) entry.check_ready = b.check_ready;
        if (!entry.launch && b.launch) entry.launch = b.launch;
        // Always take featured/order/support from bundled (source of truth for ordering)
        if (b.featured !== undefined) entry.featured = b.featured;
        if (b.order !== undefined) entry.order = b.order;
        if (b.support) entry.support = b.support;
      }
    }
    // Add bundled entries not in catalog
    for (const b of bundled) {
      if (!catalog.find(e => e.name === b.name)) catalog.push(b);
    }
    return catalog;
  }

  /**
   * Get env field definitions for an agent type.
   */
  getEnvFields(agentType) {
    const catalog = this.getCatalogSync();
    const entry = catalog.find((e) => e.name === agentType);
    return entry ? (entry.env_config || []) : [];
  }

  /**
   * Get resolve_env rules for an agent type.
   */
  getResolveRules(agentType) {
    const catalog = this.getCatalogSync();
    const entry = catalog.find((e) => e.name === agentType);
    if (!entry || !entry.resolve_env) return [];
    return entry.resolve_env.rules || [];
  }

  /**
   * Get a single catalog entry by name.
   */
  getEntry(agentType) {
    const catalog = this.getCatalogSync();
    const entry = catalog.find((e) => e.name === agentType) || null;
    if (!entry) return null;
    // Merge missing fields from bundled registry
    const bundled = this._loadBundled();
    const b = bundled.find((e) => e.name === agentType);
    if (b) {
      if (!entry.install && b.install) entry.install = b.install;
      if (!entry.check_ready && b.check_ready) entry.check_ready = b.check_ready;
      if (!entry.launch && b.launch) entry.launch = b.launch;
      if ((!entry.env_config || !entry.env_config.length) && b.env_config?.length) entry.env_config = b.env_config;
    }
    return entry;
  }

  /**
   * Force refresh from remote API.
   */
  async refresh() {
    this._catalog = _sortCatalog(this._loadBundled());
    return this._catalog;
  }

  _loadBundled() {
    try {
      const bundledPath = path.join(__dirname, '..', 'registry.json');
      if (fs.existsSync(bundledPath)) {
        return JSON.parse(fs.readFileSync(bundledPath, 'utf-8'));
      }
    } catch {}
    return [];
  }
}

module.exports = { Registry };

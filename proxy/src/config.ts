import fs from 'fs';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from './logger.js';
import { migrateConfig } from './cli/utils/config-migration.js';
import { hasClaudeOAuthCredential } from './claude-oauth.js';
import type { ProviderConfig, ProviderId } from './adapter.js';
import type { LocalProviderInfo } from './local-discovery.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Migrate config to user home and use that path
const ENV_PATH = migrateConfig();

dotenv.config({ path: ENV_PATH, quiet: true });

const MODELS_JSON_PATH = path.resolve(__dirname, '..', 'models.json');

function readCompactionSettings(): { compactionEnabled: boolean; compactionThreshold: number; compactionModel: string; compactionTailTurns: number } {
  const defaults = { compactionEnabled: true, compactionThreshold: 0.8, compactionModel: '', compactionTailTurns: 2 };
  try {
    if (fs.existsSync(MODELS_JSON_PATH)) {
      const raw = fs.readFileSync(MODELS_JSON_PATH, 'utf-8');
      const file = JSON.parse(raw);
      return {
        compactionEnabled: typeof file._compaction_enabled === 'boolean' ? file._compaction_enabled : defaults.compactionEnabled,
        compactionThreshold: typeof file._compaction_threshold === 'number' ? file._compaction_threshold : defaults.compactionThreshold,
        compactionModel: typeof file._compaction_model === 'string' ? file._compaction_model : defaults.compactionModel,
        compactionTailTurns: typeof file._compaction_tail_turns === 'number' ? file._compaction_tail_turns : defaults.compactionTailTurns,
      };
    }
  } catch { /* use defaults */ }
  return defaults;
}

const VALID_CONTEXT_STRIP_MODES = ['passthrough', 'strip', 'lite'];

function validateContextStripMode(value: string): 'strip' | 'passthrough' {
  if (VALID_CONTEXT_STRIP_MODES.includes(value)) {
    return value as 'strip' | 'passthrough';
  }
  logger.warn(`Invalid CONTEXT_STRIP_MODE '${value}', defaulting to 'passthrough'`);
  return 'passthrough';
}

export type Provider = 'nvidia' | 'openrouter';

function parsePriority(): ProviderId[] {
  const raw = (process.env.PROVIDER_PRIORITY || 'openrouter,nvidia').split(',').map(s => s.trim().toLowerCase() as ProviderId);
  return raw.length > 0 ? raw : ['openrouter', 'nvidia'];
}

const ENV_KEY_OVERRIDES: Partial<Record<ProviderId, { apiKey?: string; baseUrl?: string }>> = {
  zen: { apiKey: 'OPENCODE_API_KEY', baseUrl: 'OPENCODE_BASE_URL' },
  'claude-oauth': { baseUrl: 'CLAUDE_OAUTH_BASE_URL' },
};

export function buildProviders(priority: ProviderId[], localConfigs?: ProviderConfig[]): ProviderConfig[] {
  const fromPriority: ProviderConfig[] = priority.map((id, idx) => {
    const override = ENV_KEY_OVERRIDES[id];
    const envKey = id.toUpperCase().replace(/-/g, '_');
    const apiKeyEnv = override?.apiKey || `${envKey}_API_KEY`;
    const baseUrlEnv = override?.baseUrl || `${envKey}_BASE_URL`;
    return {
      id,
      priority: idx,
      apiKey: process.env[apiKeyEnv] || undefined,
      baseUrl: process.env[baseUrlEnv] || undefined,
      enabled: true,
    };
  });
  let merged = fromPriority;
  if (localConfigs && localConfigs.length > 0) {
    const localIds = new Set(localConfigs.map(c => c.id));
    const filtered = merged.filter(c => !localIds.has(c.id));
    const startPriority = filtered.length;
    merged = [...filtered, ...localConfigs.map((c, i) => ({ ...c, priority: startPriority + i }))];
  }
  // Claude OAuth works without an API key. When the user is signed in, keep the
  // provider available to per-model routing (models.json can map an Antigravity
  // model to `claude-oauth` even if it is not in PROVIDER_PRIORITY).
  if (!merged.some(c => c.id === 'claude-oauth') && hasClaudeOAuthCredential()) {
    merged = [...merged, {
      id: 'claude-oauth',
      priority: merged.length,
      baseUrl: process.env.CLAUDE_OAUTH_BASE_URL || undefined,
      enabled: true,
    }];
  }
  return merged;
}

function parseEnvFile(): void {
  try {
    const raw = fs.readFileSync(ENV_PATH, 'utf-8');
    for (const line of raw.split('\n')) {
      const m = line.match(/^([A-Z_]+)=(.*)/);
      if (m) process.env[m[1]] = m[2].trim();
    }
  } catch { /* ignore */ }
}

function createConfig() {
  let localProviders: ProviderConfig[] = [];

  return {
    legacyProvider: (process.env.PROVIDER || parsePriority()[0] || 'openrouter') as Provider,
    nvidiaApiKey: process.env.NVIDIA_API_KEY || '',
    nvidiaBaseUrl: process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1',
    openrouterApiKey: process.env.OPENROUTER_API_KEY || '',
    openrouterBaseUrl: process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1',
    proxyPort: parseInt(process.env.PROXY_PORT || '443', 10),
    apiPort: parseInt(process.env.API_PORT || '4000', 10),
    logLevel: process.env.LOG_LEVEL || 'info',
    retries: parseInt(process.env.PROXY_RETRIES || '10', 10),
    backoffMs: parseInt(process.env.PROXY_BACKOFF_MS || '1000', 10),
    requestTimeoutMs: parseInt(process.env.REQUEST_TIMEOUT_MS || '300000', 10),
    rateLimitGlobal: parseInt(process.env.RATE_LIMIT_GLOBAL || '60', 10),
    rateLimitProvider: parseInt(process.env.RATE_LIMIT_PROVIDER || '30', 10),
    rateLimitWindow: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
    dashboardUser: process.env.DASHBOARD_USER || '',
    dashboardPassword: process.env.DASHBOARD_PASSWORD || '',
    failoverWebhookUrl: process.env.FAILOVER_WEBHOOK_URL || '',
    contextStripMode: validateContextStripMode(process.env.CONTEXT_STRIP_MODE || 'passthrough'),
    ...readCompactionSettings(),
    providerPriority: parsePriority(),
    providers: buildProviders(parsePriority()),
    get localProviders(): ProviderConfig[] { return localProviders; },
    setLocalProviders(discovered: LocalProviderInfo[]): void {
      localProviders = discovered.filter(p => p.online).map(p => ({
        id: p.id,
        priority: 999,
        apiKey: '',
        baseUrl: p.baseUrl,
        enabled: true,
        models: p.models.reduce((acc, m) => { acc[m] = m; return acc; }, {} as Record<string, string>),
      } as ProviderConfig));
      this.providers = buildProviders(this.providerPriority, localProviders);
    },
    get isConfigured(): boolean {
      return this.providers.some((p: ProviderConfig) => {
        if (p.id === 'claude-oauth') return hasClaudeOAuthCredential();
        if (!p.apiKey) return false;
        const key = p.apiKey.trim();
        if (key.length < 10) return false;
        // Filter out placeholder values from .env.example
        if (/\.\.\.$/.test(key)) return false;
        return true;
      });
    },
    get provider(): string {
      return this.legacyProvider;
    },
    get baseUrl(): string {
      return this.legacyProvider === 'nvidia' ? this.nvidiaBaseUrl : this.openrouterBaseUrl;
    },
    get apiKey(): string {
      return this.legacyProvider === 'nvidia' ? this.nvidiaApiKey : this.openrouterApiKey;
    },
    reload(): void {
      parseEnvFile();
      this.legacyProvider = (process.env.PROVIDER || parsePriority()[0] || 'openrouter') as Provider;
      this.nvidiaApiKey = process.env.NVIDIA_API_KEY || '';
      this.nvidiaBaseUrl = process.env.NVIDIA_BASE_URL || 'https://integrate.api.nvidia.com/v1';
      this.openrouterApiKey = process.env.OPENROUTER_API_KEY || '';
      this.openrouterBaseUrl = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1';
      this.proxyPort = parseInt(process.env.PROXY_PORT || '443', 10);
      this.apiPort = parseInt(process.env.API_PORT || '4000', 10);
      this.logLevel = process.env.LOG_LEVEL || 'info';
      this.retries = parseInt(process.env.PROXY_RETRIES || '10', 10);
      this.backoffMs = parseInt(process.env.PROXY_BACKOFF_MS || '1000', 10);
      this.requestTimeoutMs = parseInt(process.env.REQUEST_TIMEOUT_MS || '300000', 10);
      this.rateLimitGlobal = parseInt(process.env.RATE_LIMIT_GLOBAL || '60', 10);
      this.rateLimitProvider = parseInt(process.env.RATE_LIMIT_PROVIDER || '30', 10);
      this.rateLimitWindow = parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10);
      this.dashboardUser = process.env.DASHBOARD_USER || '';
      this.dashboardPassword = process.env.DASHBOARD_PASSWORD || '';
      this.failoverWebhookUrl = process.env.FAILOVER_WEBHOOK_URL || '';
      this.contextStripMode = validateContextStripMode(process.env.CONTEXT_STRIP_MODE || 'passthrough');
      Object.assign(this, readCompactionSettings());
      this.providerPriority = parsePriority();
      this.providers = buildProviders(this.providerPriority, localProviders);
    },
  };
}

export const config = createConfig();

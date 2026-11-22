import * as path from 'path';
import * as os from 'os';

export const EXTENSION_ID = 'caramelo';

export const VIEW_IDS = {
  providers: 'caramelo.providers',
  workflow: 'caramelo.workflow',
} as const;

export const COMMAND_IDS = {
  newSpec: 'caramelo.newSpec',
  selectProvider: 'caramelo.selectProvider',
  startTask: 'caramelo.startTask',
  runPhase: 'caramelo.runPhase',
  approvePhase: 'caramelo.approvePhase',
  regeneratePhase: 'caramelo.regeneratePhase',
  editConstitution: 'caramelo.editConstitution',
  syncTemplates: 'caramelo.syncTemplates',
  viewChanges: 'caramelo.viewChanges',
  previewSpec: 'caramelo.previewSpec',
  applyVsCodeSettings: 'caramelo.applyVsCodeSettings',
  syncConstitution: 'caramelo.syncConstitution',
  convergeTasks: 'caramelo.convergeTasks',
  generateQuickSpec: 'caramelo.generateQuickSpec',
  approveQuickSpec: 'caramelo.approveQuickSpec',
  promoteQuickSpec: 'caramelo.promoteQuickSpec',
} as const;

export const VSCODE_SETTINGS_FILE = 'vscode-settings.json';

export const SETTINGS_KEYS = {
  providers: 'caramelo.providers',
  activeProvider: 'caramelo.activeProvider',
} as const;

export const CACHE_DIR = path.join(os.homedir(), '.caramelo', 'spec-kit');
export const TEMPLATES_CACHE_DIR = path.join(CACHE_DIR, 'templates');
export const VERSION_FILE = path.join(CACHE_DIR, 'version.json');

export const SPEC_KIT_API_URL = 'https://api.github.com/repos/github/spec-kit/releases/latest';

export const SPECS_DIR_NAME = 'specs';
export const META_FILE_NAME = '.caramelo-meta.json';

export const PHASE_FILES: Record<string, string> = {
  requirements: 'spec.md',
  design: 'plan.md',
  tasks: 'tasks.md',
};

export type ProviderType = 'openai-compatible' | 'anthropic' | 'copilot' | 'jira';

export interface ProviderConfig {
  id: string;
  name: string;
  type: ProviderType;
  endpoint: string;
  model: string;
  // Optional custom auth header (e.g. "Authorization" with "Bearer" prefix instead of "x-api-key")
  authHeader?: string;   // Header name, e.g. "Authorization", "x-api-key", "Ocp-Apim-Subscription-Key"
  authPrefix?: string;   // Value prefix, e.g. "Bearer", "Basic", "" (empty for raw token)
  // Shell command whose stdout is the API key (like Claude Code's `apiKeyHelper`).
  // When set, it replaces the key stored in SecretStorage.
  apiKeyHelper?: string;
  apiKeyHelperTtlMs?: number; // How long the helper's key is reused (default 5 min)
  // Send the helper output in its own header (e.g. "Authorization" + "Bearer") while
  // the stored key keeps going in authHeader (e.g. Azure APIM's Ocp-Apim-Subscription-Key).
  apiKeyHelperHeader?: string;
  apiKeyHelperPrefix?: string;
  // Jira-specific fields
  instanceUrl?: string;
  boardId?: string;
  boardName?: string;
  email?: string;
}

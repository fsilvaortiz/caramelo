import type { ProviderConfig } from '../constants.js';

/**
 * Zero-config start: when no LLM provider is configured and GitHub
 * Copilot models are available in VS Code, add a Copilot provider and
 * make it active, so a new user can generate a spec without an API key.
 *
 * Runs at most once per user (a global flag), so deleting the provider
 * afterwards is respected. Pure logic: VS Code access is injected.
 */
export interface CopilotModelInfo {
  family: string;
  name: string;
}

export interface AutoSetupDeps {
  /** Configured providers, from `caramelo.providers`. */
  configuredProviders(): ProviderConfig[];
  /** Copilot chat models currently available through `vscode.lm`. */
  listCopilotModels(): Promise<CopilotModelInfo[]>;
  /** Whether auto-setup already ran for this user. */
  alreadyDone(): boolean;
  markDone(): Promise<void>;
  /** Persist, register and activate the provider. */
  addProvider(config: ProviderConfig): Promise<void>;
  /** One non-modal message telling the user what happened. */
  notify(message: string): void;
  now?(): number;
}

export type AutoSetupResult = 'added' | 'has-provider' | 'already-done' | 'no-copilot';

/** Model families preferred for spec work, best first; otherwise Copilot's first model. */
const PREFERRED_FAMILIES = [/^claude-sonnet/i, /^claude/i, /^gpt-5/i, /^gpt-4\.1/i, /^gpt-4o/i];

export function pickCopilotModel(models: CopilotModelInfo[]): CopilotModelInfo | undefined {
  for (const re of PREFERRED_FAMILIES) {
    const match = models.find((m) => re.test(m.family));
    if (match) return match;
  }
  return models[0];
}

export async function autoSetupCopilot(deps: AutoSetupDeps): Promise<AutoSetupResult> {
  if (deps.alreadyDone()) return 'already-done';
  if (deps.configuredProviders().some((c) => c.type !== 'jira')) return 'has-provider';
  const model = pickCopilotModel(await deps.listCopilotModels());
  if (!model) return 'no-copilot';

  await deps.addProvider({
    id: `copilot-auto-${(deps.now ?? Date.now)()}`,
    name: 'GitHub Copilot',
    type: 'copilot',
    endpoint: '',
    model: model.family,
  });
  await deps.markDone();
  deps.notify(
    `Caramelo is using GitHub Copilot (${model.name}) — no API key needed. ` +
    `You can switch model or add another provider in the Providers panel.`,
  );
  return 'added';
}

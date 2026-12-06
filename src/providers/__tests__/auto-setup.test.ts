import { describe, it, expect, vi } from 'vitest';
import { autoSetupCopilot, pickCopilotModel, type AutoSetupDeps } from '../auto-setup.js';
import type { ProviderConfig } from '../../constants.js';

function deps(over: Partial<AutoSetupDeps> = {}) {
  let done = false;
  const added: ProviderConfig[] = [];
  const messages: string[] = [];
  const d: AutoSetupDeps = {
    configuredProviders: () => [],
    listCopilotModels: async () => [{ family: 'gpt-4o', name: 'GPT-4o' }, { family: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
    alreadyDone: () => done,
    markDone: async () => { done = true; },
    addProvider: async (c) => { added.push(c); },
    notify: (m) => messages.push(m),
    now: () => 42,
    ...over,
  };
  return { d, added, messages, isDone: () => done };
}

describe('pickCopilotModel', () => {
  it('prefers Claude Sonnet, then other Claude, then newer GPT', () => {
    expect(pickCopilotModel([{ family: 'gpt-4o', name: 'a' }, { family: 'claude-sonnet-4', name: 'b' }])?.family).toBe('claude-sonnet-4');
    expect(pickCopilotModel([{ family: 'gpt-4o', name: 'a' }, { family: 'gpt-4.1', name: 'b' }])?.family).toBe('gpt-4.1');
    expect(pickCopilotModel([{ family: 'o3-mini', name: 'a' }])?.family).toBe('o3-mini');
    expect(pickCopilotModel([])).toBeUndefined();
  });
});

describe('autoSetupCopilot', () => {
  it('adds and activates Copilot when no LLM provider is configured', async () => {
    const { d, added, messages, isDone } = deps();
    expect(await autoSetupCopilot(d)).toBe('added');
    expect(added).toEqual([{ id: 'copilot-auto-42', name: 'GitHub Copilot', type: 'copilot', endpoint: '', model: 'claude-sonnet-4' }]);
    expect(isDone()).toBe(true);
    expect(messages[0]).toMatch(/GitHub Copilot \(Claude Sonnet 4\)/);
  });

  it('a Jira-only configuration still counts as "no LLM provider"', async () => {
    const { d } = deps({ configuredProviders: () => [{ id: 'j', name: 'Jira', type: 'jira', endpoint: 'x', model: '' }] });
    expect(await autoSetupCopilot(d)).toBe('added');
  });

  it('does nothing when an LLM provider exists', async () => {
    const list = vi.fn();
    const { d, added } = deps({ configuredProviders: () => [{ id: 'o', name: 'Ollama', type: 'openai-compatible', endpoint: 'x', model: 'm' }], listCopilotModels: list });
    expect(await autoSetupCopilot(d)).toBe('has-provider');
    expect(added).toEqual([]);
    expect(list).not.toHaveBeenCalled();
  });

  it('runs only once, so a deleted auto provider is not re-added', async () => {
    const { d, added } = deps();
    await autoSetupCopilot(d);
    expect(await autoSetupCopilot(d)).toBe('already-done');
    expect(added).toHaveLength(1);
  });

  it('waits for Copilot: no models means try again later', async () => {
    const { d, isDone } = deps({ listCopilotModels: async () => [] });
    expect(await autoSetupCopilot(d)).toBe('no-copilot');
    expect(isDone()).toBe(false);
  });
});

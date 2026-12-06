import * as vscode from 'vscode';
import * as path from 'path';
import { ProviderRegistry } from './providers/registry.js';
import { OpenAICompatibleProvider } from './providers/openai-compatible.js';
import { ClaudeProvider } from './providers/claude.js';
import { CopilotProvider, getCopilotModels } from './providers/copilot.js';
import { autoSetupCopilot } from './providers/auto-setup.js';
import { ProvidersViewProvider } from './views/sidebar/providers-view.js';
import { TaskCodeLensProvider } from './views/codelens/tasks-codelens.js';
import { PhaseActionsCodeLensProvider } from './views/codelens/phase-actions-codelens.js';
import { EditorContextTracker } from './views/editor-context.js';
import { DagView } from './views/webview/dag-view.js';
import { WorkflowViewProvider } from './views/sidebar/workflow-view.js';
import { SpecWorkspace } from './specs/workspace.js';
import { TemplateManager } from './speckit/templates.js';
import { WorkflowEngine } from './specs/workflow.js';
import { selectProvider } from './commands/select-provider.js';
import { runPhase } from './commands/run-phase.js';
import { convergeTasks } from './commands/converge.js';
import { approvePhase } from './commands/approve-phase.js';
import { startTask } from './commands/start-task.js';
import { runAllTasks } from './commands/run-all-tasks.js';
import { approveQuickSpec, generateQuickSpec, promoteQuickSpec } from './commands/quick-spec.js';
import { syncTemplates } from './commands/sync-templates.js';
import { applyVsCodeSettings } from './commands/apply-vscode-settings.js';
import { editConstitution } from './commands/edit-constitution.js';
import { clarifySpec } from './commands/clarify.js';
import { analyzeConsistency, fixSingleIssue } from './commands/analyze.js';
import { AnalysisCodeLensProvider } from './views/codelens/analysis-codelens.js';
import { createSpecFromJira } from './commands/create-spec-from-jira.js';
import { generateChecklist } from './commands/generate-checklist.js';
import { TemplateSync } from './speckit/sync.js';
import { CentralConstitution, setCentralConstitution } from './constitution/central-vscode.js';
import { COMMAND_IDS, SETTINGS_KEYS } from './constants.js';
import { initProgressBar } from './progress.js';
import { log } from './utils/log.js';
import { migrateProviderSettingsToGlobal } from './utils/migrate-providers.js';
import type { ProviderConfig } from './constants.js';

/**
 * Public test surface returned by activate(). Production callers do not
 * consume it; the extension-host smoke harness uses it to inject a mock
 * provider into the registry and drive end-to-end command flows without
 * making real LLM calls. Keeping the surface minimal (only what tests
 * genuinely need) prevents the API from drifting into a load-bearing
 * runtime contract.
 */
export interface CarameloApi {
  registry: ProviderRegistry;
  workflowEngine: WorkflowEngine;
  templateManager: TemplateManager;
}

export function activate(context: vscode.ExtensionContext): CarameloApi {
  const registry = new ProviderRegistry();
  const secrets = context.secrets;

  // One-shot: lift legacy Workspace-scoped provider settings to Global so they
  // survive opening a different folder. Safe no-op if Global is already set.
  migrateProviderSettingsToGlobal().catch((err) => log.warn('provider settings migration failed:', err));

  // Register providers from settings
  const providerConfigs = vscode.workspace.getConfiguration().get<ProviderConfig[]>(SETTINGS_KEYS.providers) ?? [];
  for (const config of providerConfigs) {
    if (config.type === 'jira') continue; // Jira is not an LLM provider
    let provider;
    if (config.type === 'copilot') {
      provider = new CopilotProvider(config.id, config.name, config.model);
    } else if (config.type === 'anthropic') {
      const apiKeyId = `caramelo.provider.${config.id}.apiKey`;
      provider = new ClaudeProvider({ ...config, apiKeyId }, secrets);
    } else {
      const apiKeyId = `caramelo.provider.${config.id}.apiKey`;
      provider = new OpenAICompatibleProvider({ ...config, apiKeyId }, secrets);
    }
    provider.authenticate().catch((err) => {
      log.debug(`authenticate failed for ${provider.id}:`, err);
    });
    registry.register(provider);
  }
  registry.restoreActiveFromSettings();

  // Progress bar in status bar
  initProgressBar(context);

  // Providers WebviewView
  const providersView = new ProvidersViewProvider(registry, secrets);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ProvidersViewProvider.viewType, providersView)
  );

  // Zero-config start: no LLM provider yet + GitHub Copilot available →
  // use Copilot right away. Copilot often registers its models after
  // Caramelo activates, so retry when the model list changes. Never
  // blocks activation; runs at most once per user.
  const AUTO_SETUP_KEY = 'caramelo.autoSetup.copilotDone';
  let autoSetupRunning = false;
  const runCopilotAutoSetup = async (): Promise<void> => {
    if (autoSetupRunning) return;
    autoSetupRunning = true;
    try {
      const result = await autoSetupCopilot({
        configuredProviders: () => vscode.workspace.getConfiguration().get<ProviderConfig[]>(SETTINGS_KEYS.providers) ?? [],
        listCopilotModels: async () => (await getCopilotModels()).map((m) => ({ family: m.family, name: m.name })),
        alreadyDone: () => context.globalState.get<boolean>(AUTO_SETUP_KEY) === true,
        markDone: async () => { await context.globalState.update(AUTO_SETUP_KEY, true); },
        addProvider: async (config) => {
          const provider = new CopilotProvider(config.id, config.name, config.model);
          await provider.authenticate().catch((err) => log.debug('copilot auto-setup authenticate failed:', err));
          registry.register(provider);
          const cfg = vscode.workspace.getConfiguration();
          const existing = cfg.get<ProviderConfig[]>(SETTINGS_KEYS.providers) ?? [];
          await cfg.update(SETTINGS_KEYS.providers, [...existing, config], vscode.ConfigurationTarget.Global);
          await registry.setActive(config.id);
          providersView.refresh();
        },
        notify: (message) => {
          void vscode.window.showInformationMessage(message, 'Open Providers').then((a) => {
            if (a) void vscode.commands.executeCommand('caramelo.providers.focus');
          });
        },
      });
      if (result !== 'no-copilot') lmWatcher?.dispose();
    } catch (err) {
      log.debug('copilot auto-setup failed:', err);
    } finally {
      autoSetupRunning = false;
    }
  };
  const lmWatcher: vscode.Disposable | undefined = vscode.lm?.onDidChangeChatModels?.(() => void runCopilotAutoSetup());
  if (lmWatcher) context.subscriptions.push(lmWatcher);
  void runCopilotAutoSetup();

  // Spec Workspace
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  const specWorkspace = workspaceFolder ? new SpecWorkspace(workspaceFolder.uri) : undefined;
  const templateManager = new TemplateManager();
  const workflowEngine = new WorkflowEngine();

  // Workflow WebviewView (unified: constitution + specs + progress + tasks)
  const workflowView = new WorkflowViewProvider(context.extensionUri);
  context.subscriptions.push(
    workflowView,
    vscode.window.registerWebviewViewProvider(WorkflowViewProvider.viewType, workflowView)
  );

  // CodeLens — tasks
  const codeLensProvider = new TaskCodeLensProvider();
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ pattern: '**/*tasks*.md' }, codeLensProvider)
  );

  // CodeLens — analysis findings
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ language: 'markdown', pattern: '**/*analysis*' }, new AnalysisCodeLensProvider())
  );

  // CodeLens — phase actions (approve, regenerate, progress bar)
  const phaseActionsProvider = new PhaseActionsCodeLensProvider(workspaceFolder?.uri);
  context.subscriptions.push(
    phaseActionsProvider,
    vscode.languages.registerCodeLensProvider({ pattern: '**/specs/**/*.md' }, phaseActionsProvider)
  );

  // Editor context tracker (sets when-clause contexts for editor/title buttons)
  const editorContext = new EditorContextTracker(workspaceFolder?.uri);
  context.subscriptions.push(editorContext);

  // Template Sync (background, fire-and-forget). On a successful
  // refresh we invalidate `templateManager.cache` so the next phase
  // generation reads the new disk content instead of stale in-memory
  // copies left over from a prior session. On a first-install failure
  // (no prior cache AND network/all-files failed) we surface a one-shot
  // toast — the alternative is silent breakage where the user has no
  // templates at all and gets opaque downstream errors.
  const templateSync = new TemplateSync();
  templateSync
    .checkForUpdates()
    .then((result) => {
      if (result.updated) {
        templateManager.clearCache();
      } else if (result.reason !== 'up-to-date' && result.version === undefined) {
        vscode.window.showWarningMessage(
          'Caramelo: could not download Spec Kit templates. Using bundled fallback. ' +
          'Try "Caramelo: Sync Spec Kit Templates" once you\'re online.',
        );
      }
    })
    .catch((err) => log.warn('template sync failed:', err));

  // Central constitution: .specify/memory/constitution.md mirrors a file in a
  // remote Git repository when caramelo.constitution.repository is set.
  const centralConstitution = new CentralConstitution(workspaceFolder?.uri.fsPath);
  setCentralConstitution(centralConstitution);
  context.subscriptions.push(centralConstitution, centralConstitution.onDidChange(() => workflowView.refresh()));
  if (workspaceFolder) {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(workspaceFolder, '.specify/memory/{constitution.md,constitution-source.json}'),
    );
    const refresh = () => centralConstitution.refreshLocal();
    context.subscriptions.push(watcher, watcher.onDidChange(refresh), watcher.onDidCreate(refresh), watcher.onDidDelete(refresh));
  }
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('caramelo.constitution')) void centralConstitution.checkRemote(true);
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void centralConstitution.onActivation()),
  );
  void centralConstitution.onActivation().catch((err) => log.warn('central constitution check failed:', err));

  // Status bar. Click focuses the Providers sidebar webview — never
  // opens a top-bar QuickPick. Provider selection / editing lives
  // inline in the sidebar.
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'caramelo.providers.focus';
  const updateStatusBar = () => {
    const active = registry.activeProvider;
    if (active) {
      statusBar.text = `$(hubot) ${active.displayName}`;
      statusBar.tooltip = `Caramelo: ${active.displayName} — click to manage providers`;
    } else {
      statusBar.text = '$(hubot) No Provider';
      statusBar.tooltip = 'Caramelo: click to open the Providers panel';
    }
    statusBar.show();
  };
  registry.onDidChangeActiveProvider(updateStatusBar);
  updateStatusBar();

  // Getting started walkthrough (contributes.walkthroughs).
  context.subscriptions.push(
    vscode.commands.registerCommand('caramelo.getStarted', () =>
      vscode.commands.executeCommand('workbench.action.openWalkthrough', `${context.extension.id}#caramelo.gettingStarted`, false)),
  );
  // Walkthrough step "Choose an AI provider" completes once a provider is active.
  const updateHasProviderContext = () =>
    void vscode.commands.executeCommand('setContext', 'caramelo.hasActiveProvider', registry.activeProvider !== undefined);
  updateHasProviderContext();
  context.subscriptions.push(registry.onDidChangeActiveProvider(updateHasProviderContext));

  // Quick Spec (specs/013-quick-spec)
  const quickSpecDeps = (ws: SpecWorkspace) => ({
    workspace: ws,
    registry,
    refresh: () => {
      workflowView.refresh();
      phaseActionsProvider.fireRefresh();
      editorContext.update();
    },
  });
  const quickSpecName = (arg: string | { spec: { name: string } }): string | undefined =>
    typeof arg === 'string' ? arg : arg?.spec?.name;
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMAND_IDS.generateQuickSpec, (arg: string | { spec: { name: string } }) => {
      const sn = quickSpecName(arg);
      if (!specWorkspace || !sn) return;
      return generateQuickSpec(sn, quickSpecDeps(specWorkspace));
    }),
    vscode.commands.registerCommand(COMMAND_IDS.approveQuickSpec, (arg: string | { spec: { name: string } }) => {
      const sn = quickSpecName(arg);
      if (!specWorkspace || !sn) return;
      return approveQuickSpec(sn, quickSpecDeps(specWorkspace));
    }),
    vscode.commands.registerCommand(COMMAND_IDS.promoteQuickSpec, (arg: string | { spec: { name: string } }) => {
      const sn = quickSpecName(arg);
      if (!specWorkspace || !sn) return;
      return promoteQuickSpec(sn, quickSpecDeps(specWorkspace));
    }),
  );

  // Commands
  context.subscriptions.push(
    // Programmatic-only: accepts a providerId from the sidebar webview's
    // postMessage. Never invoked without an argument, so never falls
    // through to the legacy QuickPick.
    vscode.commands.registerCommand(COMMAND_IDS.selectProvider, (providerId?: string) => {
      if (!providerId) {
        // Human-initiated (command palette) → focus the sidebar instead
        // of the legacy top-bar picker.
        vscode.commands.executeCommand('caramelo.providers.focus');
        return;
      }
      return selectProvider(registry, secrets, providerId);
    }),
    vscode.commands.registerCommand('caramelo.addProvider', () =>
      // Routed to the sidebar's inline Add form — kept as a registered
      // command so keybindings / the command palette still work.
      vscode.commands.executeCommand('caramelo.providers.focus'),
    ),
    vscode.commands.registerCommand(COMMAND_IDS.editConstitution, () => {
      editConstitution(context, { refresh: () => workflowView.refresh() }, registry);
    }),
    vscode.commands.registerCommand(COMMAND_IDS.newSpec, () => {
      if (!specWorkspace) { vscode.window.showWarningMessage('No workspace folder open'); return; }
      // Trigger via workflow webview — the form is there now
      vscode.commands.executeCommand('caramelo.workflow.focus');
    }),
    vscode.commands.registerCommand(COMMAND_IDS.runPhase, (specNameOrItem: string | { spec: { name: string }; phase: { type: string } }, phaseType?: string) => {
      const [sn, pt] = extractSpecArgs(specNameOrItem, phaseType);
      if (!specWorkspace || !sn || !pt) return;
      runPhase(sn, pt, specWorkspace, registry, templateManager, workflowEngine, { refresh: () => workflowView.refresh() });
    }),
    vscode.commands.registerCommand(COMMAND_IDS.approvePhase, (specNameOrItem: string | { spec: { name: string }; phase: { type: string } }, phaseType?: string) => {
      const [sn, pt] = extractSpecArgs(specNameOrItem, phaseType);
      if (!specWorkspace || !sn || !pt) return;
      approvePhase(sn, pt, specWorkspace, { refresh: () => workflowView.refresh() }, phaseActionsProvider);
    }),
    vscode.commands.registerCommand(COMMAND_IDS.regeneratePhase, (specNameOrItem: string | { spec: { name: string }; phase: { type: string } }, phaseType?: string) => {
      const [sn, pt] = extractSpecArgs(specNameOrItem, phaseType);
      if (!specWorkspace || !sn || !pt) return;
      runPhase(sn, pt, specWorkspace, registry, templateManager, workflowEngine, { refresh: () => workflowView.refresh() });
    }),
    vscode.commands.registerCommand(COMMAND_IDS.startTask, async (lineNumber: number, taskText: string, docUri: vscode.Uri) => {
      await startTask(lineNumber, taskText, docUri, registry);
      workflowView.refresh();
    }),
    vscode.commands.registerCommand('caramelo.runNextTask', async (docUri: vscode.Uri) => {
      const doc = await vscode.workspace.openTextDocument(docUri);
      for (let i = 0; i < doc.lineCount; i++) {
        const text = doc.lineAt(i).text.trimStart();
        if (/^- \[ \] /.test(text)) {
          const taskText = text.replace(/^- \[ \] /, '').trim();
          await startTask(i, taskText, docUri, registry);
          workflowView.refresh();
          return;
        }
      }
      vscode.window.showInformationMessage('All tasks are complete!');
    }),
    vscode.commands.registerCommand('caramelo.createSpecFromJira', () =>
      createSpecFromJira(workspaceFolder?.uri)
    ),
    vscode.commands.registerCommand('caramelo._getJiraToken', async (providerId: string) => {
      return secrets.get(`caramelo.jira.${providerId}.token`);
    }),
    vscode.commands.registerCommand('caramelo.openDag', () => {
      const dagView = new DagView(workspaceFolder?.uri);
      dagView.show();
    }),
    vscode.commands.registerCommand(COMMAND_IDS.syncTemplates, () => syncTemplates(templateSync)),
    vscode.commands.registerCommand(COMMAND_IDS.syncConstitution, async () => {
      if (!centralConstitution.isConfigured()) {
        vscode.window.showInformationMessage('Caramelo: no central constitution is configured. Set caramelo.constitution.repository, or connect one from the Constitution editor.');
        return;
      }
      if (await centralConstitution.sync()) vscode.window.showInformationMessage('Caramelo: constitution synced from the central repository.');
    }),
    vscode.commands.registerCommand(COMMAND_IDS.applyVsCodeSettings, () => applyVsCodeSettings()),
    vscode.commands.registerCommand(COMMAND_IDS.convergeTasks, (specNameOrItem: string | { spec: { name: string } }) => {
      if (!specWorkspace) {
        vscode.window.showWarningMessage('Caramelo: open a workspace folder before running Converge.');
        return;
      }
      const sn = typeof specNameOrItem === 'string' ? specNameOrItem : specNameOrItem.spec.name;
      return convergeTasks(sn, specWorkspace, registry, { refresh: () => workflowView.refresh() });
    }),
    vscode.commands.registerCommand('caramelo.clarify', () => {
      if (editorContext.currentSpecName && specWorkspace) {
        clarifySpec(editorContext.currentSpecName, specWorkspace, registry, workflowView);
      }
    }),
    vscode.commands.registerCommand('caramelo.analyze', () => {
      if (editorContext.currentSpecName && specWorkspace) {
        analyzeConsistency(editorContext.currentSpecName, specWorkspace, registry);
      }
    }),
    vscode.commands.registerCommand('caramelo.fixAllIssues', () => {
      if (editorContext.currentSpecName && specWorkspace) {
        // Re-run analyze which now offers "Fix All Issues" in the notification
        analyzeConsistency(editorContext.currentSpecName, specWorkspace, registry);
      }
    }),
    vscode.commands.registerCommand('caramelo.fixSingleIssue', (findingText: string, docs: string[]) => {
      if (editorContext.currentSpecName && specWorkspace) {
        const specDir = path.join(specWorkspace.getSpecsRoot(), editorContext.currentSpecName);
        fixSingleIssue(specDir, { severity: 'high', finding: findingText, documents: docs, section: '' }, registry);
      }
    }),
    vscode.commands.registerCommand('caramelo.generateChecklist', () => {
      if (editorContext.currentSpecName && editorContext.currentPhaseType && specWorkspace) {
        generateChecklist(editorContext.currentSpecName, editorContext.currentPhaseType, specWorkspace, registry);
      }
    }),
    vscode.commands.registerCommand('caramelo.approvePhaseFromEditor', () => {
      if (editorContext.currentSpecName && editorContext.currentPhaseType && specWorkspace) {
        approvePhase(editorContext.currentSpecName, editorContext.currentPhaseType, specWorkspace, { refresh: () => workflowView.refresh() }, phaseActionsProvider);
        setTimeout(() => editorContext.update(), 200);
      }
    }),
    vscode.commands.registerCommand('caramelo.regeneratePhaseFromEditor', () => {
      if (editorContext.currentSpecName && editorContext.currentPhaseType && specWorkspace) {
        runPhase(editorContext.currentSpecName, editorContext.currentPhaseType, specWorkspace, registry, templateManager, workflowEngine, { refresh: () => workflowView.refresh() });
      }
    }),
    vscode.commands.registerCommand('caramelo.nextPhaseFromEditor', () => {
      if (editorContext.currentSpecName && editorContext.currentNextPhase && specWorkspace) {
        runPhase(editorContext.currentSpecName, editorContext.currentNextPhase, specWorkspace, registry, templateManager, workflowEngine, { refresh: () => workflowView.refresh() });
      }
    }),
    vscode.commands.registerCommand('caramelo.runNextTaskFromEditor', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const doc = editor.document;
      for (let i = 0; i < doc.lineCount; i++) {
        const text = doc.lineAt(i).text.trimStart();
        if (/^- \[ \] /.test(text)) {
          const taskText = text.replace(/^- \[ \] /, '').trim();
          await startTask(i, taskText, doc.uri, registry);
          workflowView.refresh();
          return;
        }
      }
      vscode.window.showInformationMessage('All tasks are complete!');
    }),
    vscode.commands.registerCommand('caramelo.runAllTasks', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      await runAllTasks(editor.document.uri, registry, {
        specsRoot: specWorkspace?.getSpecsRoot(),
        onFinished: () => {
          editorContext.update();
          workflowView.refresh();
        },
      });
    }),
    vscode.commands.registerCommand('caramelo.showLockedMessage', (reason: string) =>
      vscode.window.showInformationMessage(reason ?? 'Previous phase must be approved first')
    ),
    vscode.commands.registerCommand(COMMAND_IDS.viewChanges, () =>
      vscode.window.showInformationMessage('View Changes: Coming soon')
    ),
    registry,
    statusBar
  );

  return { registry, workflowEngine, templateManager };
}

export function deactivate(): void {
  // Cleanup handled by disposables
}

function extractSpecArgs(
  specNameOrItem: string | { spec: { name: string }; phase: { type: string } },
  phaseType?: string
): [string | undefined, string | undefined] {
  if (typeof specNameOrItem === 'string') {
    return [specNameOrItem, phaseType];
  }
  if (specNameOrItem?.spec && specNameOrItem?.phase) {
    return [specNameOrItem.spec.name, specNameOrItem.phase.type];
  }
  return [undefined, undefined];
}

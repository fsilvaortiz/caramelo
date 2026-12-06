import { spawn, type ChildProcess } from 'child_process';
import * as path from 'path';

/**
 * Which shell the agent's `bash` tool runs, per platform
 * (specs/008-cross-platform-agent-shell). POSIX uses `/bin/sh -c`;
 * Windows uses `cmd.exe /d /s /c` (like Node's `shell: true`). Users can
 * pick another shell with `caramelo.agent.shell` (e.g. PowerShell, bash).
 */
export interface ShellSpec {
  /** Executable to spawn. */
  file: string;
  /** Arguments that run `command`. */
  args(command: string): string[];
  /** Short name shown to the model and in the approval prompt. */
  name: string;
  /** Windows-only: pass arguments verbatim (needed for cmd.exe quoting). */
  windowsVerbatimArguments: boolean;
  /** Syntax hint for the tool description. */
  syntax: string;
}

function cmdShell(file: string): ShellSpec {
  return {
    file,
    // Same quoting Node uses for `shell: true` on Windows.
    args: (command) => ['/d', '/s', '/c', `"${command}"`],
    name: 'cmd.exe',
    windowsVerbatimArguments: true,
    syntax: 'Windows cmd.exe syntax (dir, type, set VAR=…, &&); use forward-compatible tools such as npm, git and node',
  };
}

function powershell(file: string): ShellSpec {
  return {
    file,
    args: (command) => ['-NoProfile', '-NonInteractive', '-Command', command],
    name: path.basename(file).toLowerCase().startsWith('pwsh') ? 'pwsh' : 'powershell',
    windowsVerbatimArguments: false,
    syntax: 'PowerShell syntax (Get-ChildItem, Get-Content, $env:VAR, ;)',
  };
}

function posixShell(file: string): ShellSpec {
  const name = path.basename(file);
  return {
    file,
    args: (command) => ['-c', command],
    name,
    windowsVerbatimArguments: false,
    syntax: 'POSIX shell syntax (ls, cat, &&, |)',
  };
}

/**
 * Resolves the shell for `platform`. `configured` is the
 * `caramelo.agent.shell` setting (empty → platform default).
 */
export function resolveShell(
  platform: NodeJS.Platform,
  configured?: string,
  env: Record<string, string | undefined> = process.env,
): ShellSpec {
  const custom = configured?.trim();
  if (custom) {
    const base = (platform === 'win32' ? path.win32 : path.posix).basename(custom).toLowerCase().replace(/\.exe$/, '');
    if (base === 'cmd') return cmdShell(custom);
    if (base === 'powershell' || base === 'pwsh') return powershell(custom);
    return posixShell(custom);
  }
  if (platform === 'win32') return cmdShell(env.ComSpec || env.COMSPEC || 'cmd.exe');
  return posixShell('/bin/sh');
}

/** Spawns `command` through `shell` so the whole process tree can be killed later. */
export function spawnShell(shell: ShellSpec, command: string, cwd: string, platform: NodeJS.Platform = process.platform): ChildProcess {
  return spawn(shell.file, shell.args(command), {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsVerbatimArguments: shell.windowsVerbatimArguments,
    windowsHide: true,
    // POSIX: make the shell a process-group leader, so killTree can stop
    // grandchildren too (npm → node, make → cc). Windows uses taskkill /T.
    detached: platform !== 'win32',
  });
}

/**
 * Kills `child` and everything it started. Returns an error string when
 * the kill could not be issued (the caller reports it to the model).
 */
export function killTree(child: ChildProcess, platform: NodeJS.Platform = process.platform): string | undefined {
  if (child.pid === undefined) return undefined;
  try {
    if (platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {
        try { child.kill(); } catch { /* already gone */ }
      });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
    return undefined;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ESRCH') return undefined; // already exited
    try {
      child.kill('SIGKILL');
      return undefined;
    } catch (err2) {
      const e2 = err2 as NodeJS.ErrnoException;
      return `kill failed: ${e2.code ?? 'EUNKNOWN'} ${e2.message ?? String(err2)}`;
    }
  }
}

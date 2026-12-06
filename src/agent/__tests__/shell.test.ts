import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveShell } from '../tools/shell.js';
import { bashTool } from '../tools/bash.js';
import { nodeFs } from '../tools/io.js';
import type { ToolContext } from '../types.js';

describe('resolveShell', () => {
  it('uses /bin/sh -c on macOS and Linux', () => {
    for (const platform of ['linux', 'darwin'] as const) {
      const s = resolveShell(platform, undefined, {});
      expect(s.file).toBe('/bin/sh');
      expect(s.args('echo hi')).toEqual(['-c', 'echo hi']);
      expect(s.name).toBe('sh');
    }
  });

  it('uses ComSpec (cmd.exe) with Node-style quoting on Windows', () => {
    const s = resolveShell('win32', undefined, { ComSpec: 'C:\\Windows\\system32\\cmd.exe' });
    expect(s.file).toBe('C:\\Windows\\system32\\cmd.exe');
    expect(s.args('npm test && echo "done"')).toEqual(['/d', '/s', '/c', '"npm test && echo "done""']);
    expect(s.windowsVerbatimArguments).toBe(true);
    expect(s.name).toBe('cmd.exe');
    expect(resolveShell('win32', undefined, {}).file).toBe('cmd.exe');
  });

  it('honours caramelo.agent.shell', () => {
    expect(resolveShell('win32', 'pwsh').args('Get-Location')).toEqual(['-NoProfile', '-NonInteractive', '-Command', 'Get-Location']);
    expect(resolveShell('win32', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe').name).toBe('powershell');
    expect(resolveShell('win32', 'C:\\Program Files\\Git\\bin\\bash.exe').args('ls')).toEqual(['-c', 'ls']);
    expect(resolveShell('linux', '/bin/zsh').name).toBe('zsh');
    expect(resolveShell('linux', '  ').file).toBe('/bin/sh');
  });

  it('tells the model which syntax to use', () => {
    expect(resolveShell('win32', undefined, {}).syntax).toMatch(/cmd\.exe/);
    expect(resolveShell('linux', undefined, {}).syntax).toMatch(/POSIX/);
  });
});

describe('bash tool on the current platform', () => {
  let tmp: string;
  const ctx = (signal?: AbortSignal): ToolContext => ({
    workspaceRoot: tmp,
    signal: signal ?? new AbortController().signal,
    log: () => { /* noop */ },
    io: nodeFs,
  });
  const node = JSON.stringify(process.execPath);

  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caramelo-shell-')); });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('runs a command and reports the shell', async () => {
    const r = await bashTool.execute({ command: 'echo cross-platform-ok' }, ctx());
    expect(r.isError).toBeFalsy();
    expect(String(r.content)).toMatch(/cross-platform-ok/);
    expect(String(r.content)).toMatch(process.platform === 'win32' ? /shell: cmd\.exe/ : /shell: sh/);
  });

  it('returns non-zero exit codes', async () => {
    const r = await bashTool.execute({ command: `${node} -e "process.exit(3)"` }, ctx());
    expect(r.isError).toBe(true);
    expect(String(r.content)).toMatch(/exit_code: 3/);
  });

  it('names the shell in its description', () => {
    expect(bashTool.description).toMatch(process.platform === 'win32' ? /cmd\.exe/ : /with sh/);
  });

  it('kills the whole process tree on timeout, grandchildren included', async () => {
    const pidFile = path.join(tmp, 'grandchild.pid');
    // The shell starts parent.js, which starts grandchild.js; the grandchild records its pid and lives forever.
    fs.writeFileSync(path.join(tmp, 'grandchild.js'), `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    fs.writeFileSync(path.join(tmp, 'parent.js'), `require('child_process').spawn(process.execPath, [${JSON.stringify(path.join(tmp, 'grandchild.js'))}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`);
    const r = await bashTool.execute({ command: `${node} parent.js`, timeout_ms: 1500 }, ctx());
    expect(String(r.content)).toMatch(/reason: timeout/);
    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf-8'));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 40 && alive(); i++) await new Promise((res) => setTimeout(res, 50));
    expect(alive()).toBe(false);
  }, 15_000);
});

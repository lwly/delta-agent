import { spawn } from 'node:child_process';

export interface ShellAdapter {
  executable: string;
  prefixArgs: string[];
  bin: string;
  args: string[];
}

export function detectShell(): ShellAdapter {
  return process.platform === 'win32'
    ? { executable: 'cmd.exe', prefixArgs: ['/d', '/s', '/c'], bin: 'cmd.exe', args: ['/d', '/s', '/c'] }
    : { executable: '/bin/sh', prefixArgs: ['-c'], bin: '/bin/sh', args: ['-c'] };
}

export function cmdAdapter(command: string, adapter: ShellAdapter): string[] {
  return [adapter.executable, ...adapter.prefixArgs, command];
}

export interface ShellResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export async function runWithShell(
  command: string,
  cwd: string,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<ShellResult> {
  const adapter = detectShell();
  return await new Promise((resolve) => {
    const child = spawn(adapter.executable, [...adapter.prefixArgs, command], {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    };
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code ?? -1));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    if (signal?.aborted) child.kill();
    signal?.addEventListener('abort', () => child.kill(), { once: true });
  });
}

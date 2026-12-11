/**
 * F-61 §3.5 `delta acp serve`：以 ACP server 形态对外提供执行后端（stdio JSON-RPC）。
 * 复用 createServeRuntime 装配（RunGateway / 配额 / 调度 / MCP / hooks 与 Web 完全同源）；
 * stdout 只承载协议帧，全部日志改走 stderr。回环 HTTP 端口带随机 token，不对外开放。
 */
import { randomBytes } from 'node:crypto';
import * as readline from 'node:readline';
import { createServeRuntime } from '@delta/host';
import { AcpServer, type AcpPermissionMode } from '@delta/core/acp-server';
import { APP_VERSION } from '@delta/core/paths';

export interface AcpServeOptions {
  db?: string;
  permission?: string;
}

export async function acpServeCommand(opts: AcpServeOptions): Promise<void> {
  const permission = opts.permission ?? 'default';
  if (permission !== 'plan' && permission !== 'default') {
    console.error(`✘ --permission 仅支持 plan | default（yolo 的双重确认无法经 ACP 完成，不开放）：${permission}`);
    process.exitCode = 1;
    return;
  }
  // stdout 专供协议帧：进程内任何 console.log（插件 / MCP / 引擎埋点）一律改道 stderr
  console.log = console.error;
  const toStderr = (line: string) => process.stderr.write(`${line}\n`);
  const runtime = await createServeRuntime({
    port: 0,
    dbPath: opts.db,
    authToken: randomBytes(24).toString('hex'),
    cronScheduler: 'off',
    log: toStderr,
    logError: toStderr,
  });
  const server = new AcpServer({
    hub: runtime.hub,
    service: runtime.service,
    write: (line) => process.stdout.write(`${line}\n`),
    permissionMode: permission as AcpPermissionMode,
    version: APP_VERSION,
  });
  toStderr(`✔ delta ACP server 就绪（stdio，权限档 ${permission}）`);

  const shutdown = () => {
    void runtime.dispose().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    void server.handleLine(line);
  });
  rl.on('close', shutdown);
}

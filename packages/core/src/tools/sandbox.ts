import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { AgentError } from '@delta/shared';

/**
 * Path sandbox: every path parameter must resolve inside projectRoot.
 * Defends against `../` escapes, absolute-path injection and, for existing
 * files, symlink resolution leaving the sandbox.
 */
export async function resolveInSandbox(projectRoot: string, userPath: string): Promise<string> {
  if (typeof userPath !== 'string' || userPath.length === 0) {
    throw new AgentError('path is required', false);
  }
  const root = await fs.realpath(projectRoot).catch(() => path.resolve(projectRoot));
  const resolved = path.resolve(root, userPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new AgentError(`path escapes project sandbox: ${userPath}`, false);
  }
  // symlink check for existing segments
  const real = await fs.realpath(resolved).catch(() => undefined);
  if (real && real !== root && !real.startsWith(root + path.sep)) {
    throw new AgentError(`symlink target escapes project sandbox: ${userPath}`, false);
  }
  // B5：沿路径向上找最深「已存在」祖先做 realpath 校验。
  // 覆盖「中间目录是指向根外的符号链接（如 sub -> /etc）、叶子尚不存在」的写逃逸：
  // 此时 realpath(叶子) 因 ENOENT 被吞成 undefined，上面的检查直接放行。
  // （对已存在目标行为不变：首个 probe 即 resolved，与上面的检查等价，可参照 files/browse.ts 的 resolveInRoot）
  let probe = resolved;
  for (;;) {
    const realProbe = await fs.realpath(probe).catch(() => undefined);
    if (realProbe !== undefined) {
      if (realProbe !== root && !realProbe.startsWith(root + path.sep)) {
        throw new AgentError(`symlink target escapes project sandbox: ${userPath}`, false);
      }
      break;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break; // 到达文件系统根仍未解析成功：由上层词法检查兜底
    probe = parent;
  }
  return resolved;
}

/** Default command whitelist — others require confirmation even in yolo. */
export const COMMAND_WHITELIST = [
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'tsc', 'vitest', 'jest',
  'git', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'find', 'echo',
  'python3', 'python', 'pip', 'cargo', 'go', 'make', 'diff', 'sort', 'uniq',
];

/**
 * 尝试从头部消费一个纯环境变量赋值（`VAR=value` / `VAR="a b"` / `VAR='x'`），
 * 返回消费的字符数；非赋值返回 -1。
 * 值里含 `$(`、反引号等命令替换的不算纯赋值——防止 `EVIL=$(curl …) pnpm test`
 * 这类把危险命令藏进赋值值的绕过。
 */
function consumePlainAssignment(s: string): number {
  const m = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(s);
  if (!m) return -1;
  const rest = s.slice(m[0].length);
  let valueLen: number;
  let unsafe: boolean;
  if (rest.startsWith('"')) {
    const end = rest.indexOf('"', 1);
    if (end === -1) return -1;
    valueLen = end + 1;
    unsafe = /\$\(|`/.test(rest.slice(1, end));
  } else if (rest.startsWith("'")) {
    const end = rest.indexOf("'", 1);
    if (end === -1) return -1;
    valueLen = end + 1;
    unsafe = false; // 单引号内不展开，安全
  } else {
    const sp = /\s/.exec(rest)?.index ?? rest.length;
    valueLen = sp;
    unsafe = /\$\(|`/.test(rest.slice(0, sp));
  }
  return unsafe ? -1 : m[0].length + valueLen;
}

/**
 * 取命令首个真实命令 token：剥离头部的 `export` 关键字与纯赋值前缀
 * （支持 `export A=1 B="x y"; cmd` 复合形态）。
 * 背景：Agent 跑测试的典型形态 `export PATH=…; pnpm -r run test`，
 * 旧实现只看首 token，会被 `export` 前缀误判为非白名单（yolo 下也弹确认）。
 */
function firstCommandToken(command: string): string {
  let s = command.trim();
  if (/^export(\s|$)/.test(s)) s = s.slice('export'.length).trimStart();
  for (;;) {
    if (s === '') return '';
    const consumed = consumePlainAssignment(s);
    if (consumed >= 0) {
      s = s.slice(consumed).trimStart();
      continue;
    }
    // 赋值后的 `;` 分隔符跳过（export VAR=x; cmd 形态）
    if (/^;\s*/.test(s)) {
      s = s.replace(/^;\s*/, '');
      continue;
    }
    break;
  }
  return s.split(/\s+/)[0] ?? '';
}

export function isWhitelistedCommand(command: string): boolean {
  return COMMAND_WHITELIST.includes(firstCommandToken(command));
}

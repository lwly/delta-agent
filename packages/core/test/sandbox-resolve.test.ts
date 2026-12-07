/**
 * B5 —— resolveInSandbox 符号链接写逃逸修复的回归单测。
 *
 * 关键场景：中间目录为指向根外的符号链接（sub -> /etc）、叶子文件尚不存在，
 * 此时 realpath(叶子) 因 ENOENT 被吞成 undefined，旧实现直接放行 → write_file
 * 写出项目根之外。符号链接用例仅 POSIX（Windows 创建 symlink 需特权）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveInSandbox } from '../src/tools/sandbox.js';

const IS_POSIX = process.platform !== 'win32';
const itPosix = IS_POSIX ? it : it.skip;

let tmpRoot = '';
let outside = '';

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'yz-sandbox-'));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), 'yz-sandbox-out-'));
  await fs.writeFile(path.join(tmpRoot, 'existing.txt'), 'hello');
});

afterEach(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

describe('resolveInSandbox', () => {
  it('目标存在且在根内 → 通过（B5 修复后行为不变的回归锚点）', async () => {
    const r = await resolveInSandbox(tmpRoot, 'existing.txt');
    // resolveInSandbox 以 realpath(projectRoot) 为基准构建路径（macOS /var → /private/var）
    expect(r).toBe(path.join(await fs.realpath(tmpRoot), 'existing.txt'));
  });

  it('叶子不存在但父目录在根内 → 通过（正常新建文件路径）', async () => {
    const r = await resolveInSandbox(tmpRoot, 'new-dir/new.txt');
    expect(r).toBe(path.join(await fs.realpath(tmpRoot), 'new-dir/new.txt'));
  });

  it('词法越界（../）→ 拒绝', async () => {
    await expect(resolveInSandbox(tmpRoot, '../secret')).rejects.toThrow('path escapes project sandbox');
  });

  itPosix('目标已存在且经符号链接指向根外 → 拒绝（既有行为回归）', async () => {
    await fs.writeFile(path.join(outside, 'secret.txt'), 'x');
    await fs.symlink(outside, path.join(tmpRoot, 'sub'));
    await expect(resolveInSandbox(tmpRoot, 'sub/secret.txt')).rejects.toThrow(
      'symlink target escapes project sandbox',
    );
  });

  itPosix('B5：中间目录为外向符号链接、叶子不存在 → 拒绝（写逃逸）', async () => {
    await fs.symlink(outside, path.join(tmpRoot, 'sub'));
    await expect(resolveInSandbox(tmpRoot, 'sub/new.txt')).rejects.toThrow(
      'symlink target escapes project sandbox',
    );
  });

  itPosix('B5：更深层叶子（中间目录为外向符号链接）→ 拒绝', async () => {
    await fs.symlink(outside, path.join(tmpRoot, 'sub'));
    await expect(resolveInSandbox(tmpRoot, 'sub/deep/nested/new.txt')).rejects.toThrow(
      'symlink target escapes project sandbox',
    );
  });

  itPosix('根内符号链接指向根内目标 → 放行', async () => {
    await fs.symlink(path.join(tmpRoot, 'existing.txt'), path.join(tmpRoot, 'link.txt'));
    const r = await resolveInSandbox(tmpRoot, 'link.txt');
    expect(r).toBe(path.join(await fs.realpath(tmpRoot), 'link.txt'));
  });

  // QA 补测：`..` 与外向符号链接组合但词法解析落在根内 —— probe 循环不得误伤。
  // path.resolve 先归一化掉 sub/..，最终目标是根内新建文件，应放行。
  itPosix('B5：`..` 与外向符号链接组合但词法落在根内 → 放行（无误伤）', async () => {
    await fs.symlink(outside, path.join(tmpRoot, 'sub'));
    const r = await resolveInSandbox(tmpRoot, 'sub/../new.txt');
    expect(r).toBe(path.join(await fs.realpath(tmpRoot), 'new.txt'));
  });

  // QA 补测：请求项目根本身（'.' / '' 归一化后等于 root）→ probe 首个探针即
  // realpath(root) === root，必须正常放行（目录枚举等场景依赖该路径）。
  it('请求项目根本身 → 放行', async () => {
    const realRoot = await fs.realpath(tmpRoot);
    expect(await resolveInSandbox(tmpRoot, '.')).toBe(realRoot);
  });
});

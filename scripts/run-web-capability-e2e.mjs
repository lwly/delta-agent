#!/usr/bin/env node
import { execFileSync } from 'node:child_process';

const mode = process.argv[2];
if (mode !== 'perf' && mode !== 'terminal') {
  throw new Error('用法：node scripts/run-web-capability-e2e.mjs <perf|terminal>');
}

const env = { ...process.env };
if (mode === 'perf') env.E2E_SEED_MESSAGES = '5000';
else env.E2E_REQUIRE_TERMINAL = '1';

const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const options = { env, stdio: 'inherit', shell: process.platform === 'win32' };
execFileSync(pnpm, ['run', 'build:deps'], options);
execFileSync(pnpm, ['--filter', '@delta/web', 'run', 'build'], options);
execFileSync(pnpm, ['--filter', '@delta/e2e', 'test', '--', `web/${mode}.spec.ts`], options);

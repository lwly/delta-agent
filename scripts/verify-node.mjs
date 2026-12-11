#!/usr/bin/env node
/**
 * 根 package.json engines（>=20.3）与原生模块（better-sqlite3 / SEA）前置检查。
 */
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 3)) {
  console.error(`✘ 需要 Node >= 20.3（当前 ${process.versions.node}）。安装：nvm install 20 && nvm use`);
  process.exit(1);
}

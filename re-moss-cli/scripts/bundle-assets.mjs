#!/usr/bin/env node
/**
 * Bundles rdk-device-mcp compiled output, global RDK protocol, and verified local
 * skills into ./bundled/ so `@d-robotics/re-moss` is 100% self-contained when
 * installed globally from npm (`npm install -g @d-robotics/re-moss`).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(CLI_ROOT, '..');
const BUNDLED_ROOT = path.join(CLI_ROOT, 'bundled');

const mcpPkgDir = path.join(REPO_ROOT, 'rdk-device-mcp');
const mcpDistDir = path.join(mcpPkgDir, 'dist');
const protocolSrc = path.join(mcpPkgDir, 'rdk-instructions.md');
const skillsSrc = path.join(REPO_ROOT, '.agents', 'skills');

if (!fs.existsSync(mcpPkgDir)) {
  if (fs.existsSync(path.join(BUNDLED_ROOT, 'rdk-device-mcp', 'index.js'))) {
    console.log('[bundle-assets] Using pre-bundled assets.');
    process.exit(0);
  }
  throw new Error(`Missing monorepo sibling ${mcpPkgDir} and no pre-bundled assets found.`);
}

// Ensure rdk-device-mcp is freshly compiled
if (!fs.existsSync(path.join(mcpDistDir, 'index.js'))) {
  console.log('[bundle-assets] Building rdk-device-mcp...');
  execFileSync('npm', ['run', 'build'], { cwd: mcpPkgDir, stdio: 'inherit' });
} else {
  // Always compile latest TypeScript changes if node_modules exists
  if (fs.existsSync(path.join(mcpPkgDir, 'node_modules'))) {
    execFileSync('npm', ['run', 'build'], { cwd: mcpPkgDir, stdio: 'inherit' });
  }
}

fs.rmSync(BUNDLED_ROOT, { recursive: true, force: true });
fs.mkdirSync(BUNDLED_ROOT, { recursive: true });

// 1. Copy compiled rdk-device-mcp JS files (no .map/.d.ts bloat)
function copyDirFiltered(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(s, d);
    } else if (entry.name.endsWith('.js')) {
      fs.copyFileSync(s, d);
    }
  }
}

const bundledMcpDir = path.join(BUNDLED_ROOT, 'rdk-device-mcp');
copyDirFiltered(mcpDistDir, bundledMcpDir);
fs.chmodSync(path.join(bundledMcpDir, 'index.js'), 0o755);

// 2. Copy global RDK operating protocol
if (!fs.existsSync(protocolSrc)) {
  throw new Error(`Missing protocol file: ${protocolSrc}`);
}
fs.copyFileSync(protocolSrc, path.join(BUNDLED_ROOT, 'rdk-instructions.md'));

// 3. Copy verified local skills
const bundledSkillsDir = path.join(BUNDLED_ROOT, 'skills');
if (fs.existsSync(skillsSrc)) {
  fs.cpSync(skillsSrc, bundledSkillsDir, { recursive: true });
} else {
  fs.mkdirSync(bundledSkillsDir, { recursive: true });
}

console.log('[bundle-assets] Bundled self-contained assets into', BUNDLED_ROOT);

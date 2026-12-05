#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';

const EXTENSION_ROOT = resolve(import.meta.dirname, '..');
const DIST_DIR = join(EXTENSION_ROOT, 'dist');
const RELEASE_DIR = join(EXTENSION_ROOT, 'release');

const DISALLOWED_DIST_PATTERNS = [/\.([cm]?tsx?|d\.ts)$/i, /\.(pem|key|crx|log)$/i, /(^|\/)\.env(\.|$)/i];

const FORBIDDEN_PATH_PATTERNS = [
  /\.map$/i,
  /\.md$/i,
  /(^|\/)(CHROMEWEBSTORE|PRIVACY|README|CHANGELOG)(\.md)?$/i,
  /(^|\/)(\.DS_Store|Thumbs\.db)$/i,
  /(^|\/)(test|tests|__tests__|\.git|node_modules)(\/|$)/i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  ...DISALLOWED_DIST_PATTERNS
];

const REQUIRED_DIST_FILES = [
  'manifest.json',
  'icons/icon-16.png',
  'icons/icon-32.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
  'brand/mark.svg',
  'brand/mark-mono-ink.svg',
  'brand/mark-mono-paper.svg',
  'brand/wave.svg',
  'brand/think.svg',
  'brand/run.svg',
  'brand/search.svg',
  'brand/cheer.svg',
  '_locales/en/messages.json',
  '_locales/zh_CN/messages.json',
  '_locales/zh_TW/messages.json',
  'src/background/service-worker.js',
  // The scripts the worker imports at install (src/background/installed-scripts.ts): one missing fails the worker.
  ...JSON.parse(readFileSync(join(EXTENSION_ROOT, 'src/background/installed-scripts.json'), 'utf8')).map(script =>
    script.url.replace(/^\//, '')
  ),
  'src/sidepanel/sidepanel.html',
  'src/settings/settings.html',
  'src/onboarding/onboarding.html',
  'src/permissions/mic-permission.html',
  'src/worklets/pcm-capture-worklet.js',
  'src/content/page-bridge.js',
  'src/content/network-hook.js',
  'src/content/spa-observer.js',
  'src/content/webmcp-shim.js'
];

function isForbidden(relPath) {
  return FORBIDDEN_PATH_PATTERNS.some(pattern => pattern.test(relPath));
}

function isDisallowedDistArtifact(relPath) {
  return DISALLOWED_DIST_PATTERNS.some(pattern => pattern.test(relPath));
}

function normalizeManifestPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    return null;
  }
  const normalized = rawPath.trim().replace(/^\.?\//, '');
  if (normalized.includes('..') || /^[a-z]+:/i.test(normalized)) {
    throw new Error(`Invalid file path in dist/manifest.json: ${rawPath}`);
  }
  return normalized;
}

function collectManifestReferencedFiles(distManifest) {
  const paths = new Set();
  const add = value => {
    const normalized = normalizeManifestPath(value);
    if (normalized) {
      paths.add(normalized);
    }
  };
  const addIconField = iconField => {
    if (typeof iconField === 'string') {
      add(iconField);
    } else if (iconField && typeof iconField === 'object') {
      for (const value of Object.values(iconField)) {
        add(value);
      }
    }
  };

  addIconField(distManifest.icons);
  addIconField(distManifest.action?.default_icon);
  add(distManifest.action?.default_popup);
  add(distManifest.side_panel?.default_path);
  add(distManifest.options_ui?.page);
  add(distManifest.options_page);
  add(distManifest.background?.service_worker);
  add(distManifest.devtools_page);

  if (typeof distManifest.default_locale === 'string' && distManifest.default_locale.trim() !== '') {
    add(`_locales/${distManifest.default_locale.trim()}/messages.json`);
  }

  if (Array.isArray(distManifest.content_scripts)) {
    for (const cs of distManifest.content_scripts) {
      for (const file of cs?.js ?? []) {
        add(file);
      }
      for (const file of cs?.css ?? []) {
        add(file);
      }
    }
  }

  if (Array.isArray(distManifest.web_accessible_resources)) {
    for (const entry of distManifest.web_accessible_resources) {
      for (const resource of entry?.resources ?? []) {
        if (typeof resource === 'string' && !resource.includes('*')) {
          add(resource);
        }
      }
    }
  }

  if (Array.isArray(distManifest.declarative_net_request?.rule_resources)) {
    for (const rule of distManifest.declarative_net_request.rule_resources) {
      add(rule?.path);
    }
  }

  if (Array.isArray(distManifest.sandbox?.pages)) {
    for (const page of distManifest.sandbox.pages) {
      add(page);
    }
  }

  return [...paths].sort();
}

function collectFiles(dir, prefix = '') {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results.sort();
}

function main() {
  const manifest = JSON.parse(readFileSync(join(EXTENSION_ROOT, 'manifest.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(EXTENSION_ROOT, 'package.json'), 'utf8'));

  if (manifest.version !== pkg.version) {
    throw new Error(`Version mismatch: manifest.json=${manifest.version} vs package.json=${pkg.version}`);
  }

  const distManifestPath = join(DIST_DIR, 'manifest.json');
  if (!existsSync(distManifestPath)) {
    throw new Error('dist/manifest.json not found. Run `pnpm build` before `pnpm package`.');
  }

  const distManifest = JSON.parse(readFileSync(distManifestPath, 'utf8'));
  if (distManifest.version !== manifest.version || distManifest.version !== pkg.version) {
    throw new Error(
      `Stale dist/manifest.json: dist=${distManifest.version} vs manifest.json=${manifest.version} vs package.json=${pkg.version}. Run \`pnpm build\` before \`pnpm package\`.`
    );
  }

  const allFiles = collectFiles(DIST_DIR);
  const disallowedInDist = allFiles.filter(file => isDisallowedDistArtifact(file));
  if (disallowedInDist.length > 0) {
    throw new Error(`Disallowed source/key/log artifacts found in dist/: ${disallowedInDist.join(', ')}`);
  }

  const filteredFiles = allFiles.filter(file => !isForbidden(file));
  const fileSet = new Set(filteredFiles);

  for (const manifestFile of collectManifestReferencedFiles(distManifest)) {
    if (!fileSet.has(manifestFile)) {
      throw new Error(`File referenced by dist/manifest.json missing from dist/: ${manifestFile}`);
    }
  }

  for (const required of REQUIRED_DIST_FILES) {
    if (!fileSet.has(required)) {
      throw new Error(`Required CWS bundle file missing from dist/: ${required}`);
    }
  }

  mkdirSync(RELEASE_DIR, { recursive: true });
  const zipName = `wukongmind-extension-${manifest.version}.zip`;
  const zipPath = join(RELEASE_DIR, zipName);
  rmSync(zipPath, { force: true });

  execFileSync('zip', ['-X', '-q', zipPath, ...filteredFiles], {
    cwd: DIST_DIR,
    stdio: 'inherit'
  });

  const archiveEntries = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);

  if (!archiveEntries.includes('manifest.json')) {
    throw new Error('Packaged ZIP is missing manifest.json at archive root.');
  }

  const forbiddenInArchive = archiveEntries.filter(entry => isForbidden(entry));
  if (forbiddenInArchive.length > 0) {
    throw new Error(`Forbidden files leaked into CWS ZIP: ${forbiddenInArchive.join(', ')}`);
  }

  const bytes = statSync(zipPath).size;
  console.log(`Packaged ${zipPath} (${archiveEntries.length} files, ${bytes} bytes)`);
}

main();

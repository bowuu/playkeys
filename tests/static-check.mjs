#!/usr/bin/env node
/**
 * Playkeys Static Integrity Check (Zero external dependencies)
 * Verifies JS syntax, ES module import/export consistency, manifest & HTML assets,
 * version parity, and DOM ID wiring without requiring npm packages or build steps.
 * Usage: node tests/static-check.mjs
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function collectFiles(dir, exts) {
  const fullDir = path.join(ROOT, dir);
  if (!fs.existsSync(fullDir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(rel, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(rel);
    }
  }
  return results;
}

/**
 * Strip JS comments and string/template literals (retaining spaces/newlines)
 * so identifier scans don't match prose or URLs.
 */
function stripCommentsAndStrings(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      out += ' ';
      i++;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') i += 2;
        else i++;
      }
      i++;
      continue;
    }
    if (ch === '`') {
      out += ' ';
      i++;
      while (i < len && source[i] !== '`') {
        if (source[i] === '\\') {
          i += 2;
        } else if (source[i] === '$' && source[i + 1] === '{') {
          i += 2;
          out += ' ';
          let depth = 1;
          while (i < len && depth > 0) {
            if (source[i] === '{') depth++;
            else if (source[i] === '}') depth--;
            if (depth > 0) out += source[i];
            i++;
          }
        } else {
          if (source[i] === '\n') out += '\n';
          i++;
        }
      }
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function checkSyntax() {
  const dirs = ['background', 'content', 'popup', 'options', 'shared', 'tests'];
  const jsFiles = dirs.flatMap((d) => collectFiles(d, ['.js', '.mjs']));
  for (const rel of jsFiles) {
    execFileSync(process.execPath, ['--check', path.join(ROOT, rel)], { stdio: 'pipe' });
  }
  return jsFiles.length;
}

function checkModules() {
  const sharedFiles = collectFiles('shared', ['.js']).map((p) => p.replace(/\\/g, '/'));
  const exportsByFile = new Map();

  for (const rel of sharedFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const exportsSet = new Set();
    for (const m of src.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
      exportsSet.add(m[1]);
    }
    for (const m of src.matchAll(/\bexport\s*\{([^}]+)\}/gs)) {
      for (const part of m[1].split(',')) {
        const pieces = part.trim().split(/\s+as\s+/);
        const exportedName = (pieces[1] || pieces[0]).trim();
        if (exportedName) exportsSet.add(exportedName);
      }
    }
    exportsByFile.set(rel, exportsSet);
  }

  const moduleFiles = [
    'background/background.js',
    'popup/popup.js',
    'options/options.js',
    ...sharedFiles,
  ];

  for (const rel of moduleFiles) {
    const absPath = path.join(ROOT, rel);
    const src = fs.readFileSync(absPath, 'utf8');
    const importedNames = new Set();

    for (const m of src.matchAll(/\bimport\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]\s*;?/gs)) {
      const spec = m[2];
      assert.ok(spec.startsWith('.'), `${rel}: unexpected non-relative import "${spec}"`);
      const resolvedRel = path.relative(ROOT, path.resolve(path.dirname(absPath), spec)).replace(/\\/g, '/');
      assert.ok(fs.existsSync(path.join(ROOT, resolvedRel)), `${rel}: missing import target ${resolvedRel}`);

      const targetExports = exportsByFile.get(resolvedRel);
      for (const part of m[1].split(',')) {
        const pieces = part.trim().split(/\s+as\s+/);
        const origName = pieces[0]?.trim();
        const localName = (pieces[1] || pieces[0])?.trim();
        if (!origName) continue;
        if (targetExports) {
          assert.ok(targetExports.has(origName), `${rel}: "${origName}" is not exported by ${resolvedRel}`);
        }
        if (localName) importedNames.add(localName);
      }
    }

    const codeOnly = stripCommentsAndStrings(src).replace(/\bimport\s*\{[^}]+\}\s*from\s*;?/gs, '');
    const declaredNames = new Set([
      ...[...codeOnly.matchAll(/\b(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)].map((m) => m[1]),
    ]);

    for (const [sharedRel, sharedExports] of exportsByFile) {
      if (sharedRel === rel) continue;
      for (const name of sharedExports) {
        const re = new RegExp(`(?<![.\\w$])${name}(?![\\w$:])`);
        if (re.test(codeOnly)) {
          assert.ok(
            importedNames.has(name) || declaredNames.has(name),
            `${rel}: "${name}" (exported by ${sharedRel}) is referenced without being imported or declared`
          );
        }
      }
    }
  }

  return moduleFiles.length;
}

function checkManifestAndAssets() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.ok(/^\d+\.\d+\.\d+$/.test(manifest.version), `Invalid manifest version: ${manifest.version}`);

  const manifestPaths = new Set([
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
    manifest.action?.default_popup,
    manifest.options_ui?.page,
    manifest.background?.service_worker,
    ...(manifest.content_scripts || []).flatMap((cs) => cs.js || []),
  ].filter(Boolean));

  for (const rel of manifestPaths) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `manifest.json references missing file: ${rel}`);
  }

  const bgJs = fs.readFileSync(path.join(ROOT, 'background/background.js'), 'utf8');
  for (const m of bgJs.matchAll(/['"]\/?(icons\/[A-Za-z0-9_.-]+\.png)['"]/g)) {
    assert.ok(fs.existsSync(path.join(ROOT, m[1])), `background/background.js references missing icon: ${m[1]}`);
  }

  const optionsHtml = fs.readFileSync(path.join(ROOT, 'options/options.html'), 'utf8');
  assert.ok(
    optionsHtml.includes(`for Plex Web &bull; v${manifest.version}`),
    `options/options.html version tag does not match for Plex Web &bull; v${manifest.version}`
  );

  for (const htmlRel of ['popup/popup.html', 'options/options.html']) {
    const htmlAbs = path.join(ROOT, htmlRel);
    const html = fs.readFileSync(htmlAbs, 'utf8');
    for (const m of html.matchAll(/\b(?:src|href)=["']([^"'#][^"']*)["']/gi)) {
      const target = m[1];
      if (/^(https?:|data:|mailto:|chrome:)/i.test(target)) continue;
      const assetPath = path.resolve(path.dirname(htmlAbs), target.split('?')[0]);
      assert.ok(fs.existsSync(assetPath), `${htmlRel} references missing local asset: ${target}`);
    }
  }

  for (const [jsRel, htmlRel] of [
    ['popup/popup.js', 'popup/popup.html'],
    ['options/options.js', 'options/options.html'],
  ]) {
    const js = fs.readFileSync(path.join(ROOT, jsRel), 'utf8');
    const html = fs.readFileSync(path.join(ROOT, htmlRel), 'utf8');
    const htmlIdMatches = [...html.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]);
    const seenIds = new Set();
    for (const id of htmlIdMatches) {
      assert.ok(!seenIds.has(id), `${htmlRel} contains duplicate id="${id}"`);
      seenIds.add(id);
    }
    for (const m of js.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)) {
      assert.ok(seenIds.has(m[1]), `${jsRel} calls getElementById("${m[1]}") missing from ${htmlRel}`);
    }
  }

  const manifestCommands = new Set(Object.keys(manifest.commands || {}));
  const optionsCommands = new Set(
    [...optionsHtml.matchAll(/\bdata-command=["']([^"']+)["']/g)].map((m) => m[1])
  );
  for (const cmd of manifestCommands) {
    assert.ok(optionsCommands.has(cmd), `manifest.json command "${cmd}" missing data-command row in options/options.html`);
  }
  for (const cmd of optionsCommands) {
    assert.ok(manifestCommands.has(cmd), `options/options.html data-command="${cmd}" missing from manifest.json commands`);
  }

  return manifest.version;
}

function checkCssIntegrity() {
  const sharedTokensRel = 'shared/theme-tokens.css';
  const cssFiles = [sharedTokensRel, 'popup/popup.css', 'options/options.css'];
  const globalDefined = new Set();

  for (const rel of cssFiles) {
    const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    let open = 0;
    let close = 0;
    for (const ch of css) {
      if (ch === '{') open += 1;
      else if (ch === '}') close += 1;
      assert.ok(close <= open, `${rel}: unmatched closing brace`);
    }
    assert.equal(open, close, `${rel}: unbalanced braces (${open} open vs ${close} close)`);
    if (rel === sharedTokensRel) {
      for (const m of css.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)) {
        globalDefined.add(m[1]);
      }
    }
  }

  for (const rel of cssFiles) {
    const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    const defined = new Set([
      ...globalDefined,
      ...[...css.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)].map((m) => m[1])
    ]);
    for (const m of css.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)\s*(,)?/g)) {
      const varName = m[1];
      const hasFallback = Boolean(m[2]);
      if (!hasFallback) {
        assert.ok(defined.has(varName), `${rel}: undefined CSS custom property ${varName} without fallback`);
      }
    }
  }
  return cssFiles.length;
}

async function checkThemeInitParity() {
  const { VALID_THEMES } = await import('../shared/prefs.js');
  const { VALID_BACKGROUND_IDS } = await import('../shared/accents.js');
  const themeInit = fs.readFileSync(path.join(ROOT, 'popup/theme-init.js'), 'utf8');

  const themeArrMatch = themeInit.match(/\[([^\]]+)\]\.includes\(themePref\)/);
  assert.ok(themeArrMatch, 'popup/theme-init.js: missing themePref allowlist');
  const initThemes = [...themeArrMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  const expectedThemes = [...VALID_THEMES].filter((t) => t !== 'auto').sort();
  assert.deepEqual([...initThemes].sort(), expectedThemes, 'popup/theme-init.js theme allowlist out of sync with shared/prefs.js');

  const bgArrMatch = themeInit.match(/\[([^\]]+)\]\.includes\(cachedBg\)/);
  assert.ok(bgArrMatch, 'popup/theme-init.js: missing cachedBg allowlist');
  const initBgs = [...bgArrMatch[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual([...initBgs].sort(), [...VALID_BACKGROUND_IDS].sort(), 'popup/theme-init.js background allowlist out of sync with shared/accents.js');
}

const syntaxCount = checkSyntax();
const moduleCount = checkModules();
const version = checkManifestAndAssets();
const cssCount = checkCssIntegrity();
await checkThemeInitParity();
console.log(`STATIC CHECK PASSED (v${version}): ${syntaxCount} JS/MJS syntax OK, ${moduleCount} ES modules OK, ${cssCount} CSS files OK, manifest/HTML/DOM/commands/theme-init parity OK.`);

// Finds (and optionally removes) CSS rules whose class selectors are never used by the app.
//
//   node scripts/find-unused-css.mjs            report only
//   node scripts/find-unused-css.mjs --write    remove unused selectors/rules in place
//
// A class counts as used if its name appears anywhere in src/**/*.ts(x) or index.html
// (string literals included), or starts with a prefix built dynamically in a template
// literal (e.g. `base-${base}`). Leaflet's own classes are always kept.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const write = process.argv.includes('--write');
const CSS_FILES = ['src/styles.css', 'src/landing.css', 'public/motion.css'];

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)],
  );
}
const sources = walk(path.join(root, 'src'))
  .filter((f) => /\.(tsx?|jsx?)$/.test(f))
  .concat(path.join(root, 'index.html'));
const code = sources.map((f) => fs.readFileSync(f, 'utf8')).join('\n');

const tokens = new Set(code.match(/[A-Za-z_][\w-]*/g));
const dynamicPrefixes = [...code.matchAll(/([A-Za-z][\w-]*-)\$\{/g)].map((m) => m[1]);
const isUsed = (cls) =>
  cls.startsWith('leaflet-') || tokens.has(cls) || dynamicPrefixes.some((p) => cls.startsWith(p));

/** Classes a selector requires to match (ignores those inside :not(...)). */
function requiredClasses(selector) {
  let s = selector;
  // Drop :not(...) groups (one level of nesting is enough for this codebase).
  s = s.replace(/:not\((?:[^()]|\([^()]*\))*\)/g, '');
  // Drop attribute selectors and quoted strings so dots inside them are ignored.
  s = s.replace(/\[[^\]]*\]/g, '').replace(/(['"]).*?\1/g, '');
  return [...s.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)].map((m) => m[1]);
}

const report = {};
for (const rel of CSS_FILES) {
  const file = path.join(root, rel);
  const css = fs.readFileSync(file, 'utf8');
  const ast = postcss.parse(css);
  const removedClasses = new Set();
  let removedRules = 0,
    trimmedRules = 0;
  ast.walkRules((rule) => {
    if (rule.parent?.type === 'atrule' && /keyframes/i.test(rule.parent.name)) return;
    const keep = rule.selectors.filter((sel) => {
      const dead = requiredClasses(sel).filter((c) => !isUsed(c));
      dead.forEach((c) => removedClasses.add(c));
      return dead.length === 0;
    });
    if (keep.length === rule.selectors.length) return;
    if (keep.length === 0) {
      rule.remove();
      removedRules++;
    } else {
      rule.selectors = keep;
      trimmedRules++;
    }
  });
  // Remove @media / @supports blocks left empty.
  let changed = true;
  while (changed) {
    changed = false;
    ast.walkAtRules((at) => {
      if (/^(media|supports|container)$/i.test(at.name) && (!at.nodes || at.nodes.every((n) => n.type === 'comment'))) {
        at.remove();
        changed = true;
      }
    });
  }
  const out = ast.toString().replace(/\n{3,}/g, '\n\n');
  report[rel] = {
    linesBefore: css.split('\n').length,
    linesAfter: out.split('\n').length,
    removedRules,
    trimmedRules,
    unusedClasses: [...removedClasses].sort(),
  };
  if (write) fs.writeFileSync(file, out);
}
console.log(JSON.stringify(report, null, 1));

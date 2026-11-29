import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('Nexus Bank crystal icon is sourced from the shared crystal.svg asset', () => {
  const icons = read('public/js/icons.js');
  const svg = read('public/assets/crystal.svg');
  assert.match(icons, /if \(name === 'market'\)/);
  assert.match(icons, /img\.src = '\/assets\/crystal\.svg'/);
  assert.match(svg, /linearGradient/);
  assert.match(svg, /<path/);
});

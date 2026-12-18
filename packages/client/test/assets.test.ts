/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The Kenney sprites are vendored (the old download script broke when kenney.nl
// moved downloads behind a JS-only endpoint). These checks keep the credit file
// in step with the files we ship and the files BootScene asks for.
const assetsDir = new URL('../public/assets/', import.meta.url);
const bootSource = readFileSync(new URL('../src/scenes/BootScene.ts', import.meta.url), 'utf8');
const sprites = readdirSync(assetsDir).filter((f) => f.endsWith('.png'));

describe('vendored assets', () => {
  it('ship a licence file that credits Kenney and names CC0', () => {
    const licence = readFileSync(new URL('LICENSE.txt', assetsDir), 'utf8');
    expect(licence).toMatch(/Kenney/);
    expect(licence).toMatch(/CC0 1\.0/);
    expect(licence).toMatch(/https:\/\/kenney\.nl\/assets\/top-down-shooter/);
    expect(licence).toMatch(/https:\/\/kenney\.nl\/assets\/particle-pack/);
  });

  it('list every shipped sprite in the licence file', () => {
    const licence = readFileSync(new URL('LICENSE.txt', assetsDir), 'utf8');
    expect(sprites.length).toBeGreaterThan(0);
    for (const file of sprites) expect(licence).toContain(file);
  });

  it('include every sprite BootScene loads', () => {
    const loaded = [...bootSource.matchAll(/'assets\/([^']+)'/g)].map((m) => m[1]);
    expect(loaded.length).toBeGreaterThan(0);
    for (const file of loaded) expect(sprites).toContain(file);
  });
});

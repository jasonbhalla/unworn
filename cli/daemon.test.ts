import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { defaultSession, projectFolder, sessionPaths } from './daemon.js';

describe('the session of a command that names none', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'unworn-daemon-test-')));
  afterAll(() => rmSync(base, { recursive: true, force: true }));
  const make = (...parts: string[]) => {
    const folder = join(base, ...parts);
    mkdirSync(folder, { recursive: true });
    return folder;
  };

  it('belongs to the nearest folder with a .git, else with a package.json, else the folder itself', () => {
    const repo = make('repo');
    mkdirSync(join(repo, '.git'));
    const inner = make('repo', 'packages', 'app');
    writeFileSync(join(inner, 'package.json'), '{}');
    const deep = make('repo', 'packages', 'app', 'src');
    // A repository is one project, whatever packages it holds.
    expect(projectFolder(deep)).toBe(repo);
    expect(projectFolder(repo)).toBe(repo);

    const plain = make('plain');
    writeFileSync(join(plain, 'package.json'), '{}');
    expect(projectFolder(make('plain', 'tests', 'e2e'))).toBe(plain);

    const bare = make('bare', 'folder');
    expect(projectFolder(bare)).toBe(bare);
  });

  it('has a name of its own for each folder, the same every time, that fits a socket path', () => {
    const one = make('same-name');
    const two = make('elsewhere', 'same-name');
    const a = defaultSession(one);
    const b = defaultSession(two);
    expect(a.folder).toBe(one);
    expect(a.name).toMatch(/^same-name-[0-9a-f]{6}$/);
    expect(b.name).toMatch(/^same-name-[0-9a-f]{6}$/);
    expect(a.name).not.toBe(b.name);
    expect(defaultSession(one)).toEqual(a);

    const long = make('a-folder-with-a-very-long-name-indeed-that-goes-on-and-on');
    const named = defaultSession(long);
    expect(named.name.length).toBeLessThanOrEqual(23);
    if (process.platform !== 'win32') {
      expect(Buffer.byteLength(sessionPaths(named.name).socket)).toBeLessThanOrEqual(100);
    }
    // A name that would start with a dot or be empty is still a name.
    expect(defaultSession(make('.hidden')).name).toMatch(/^hidden-[0-9a-f]{6}$/);
  });
});

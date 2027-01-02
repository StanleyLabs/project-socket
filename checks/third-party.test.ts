import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const listPath = path.join(repoRoot, 'THIRD_PARTY.md');

type DirectDep = { name: string; version: string };

function workspaceManifests(): string[] {
  const found = [path.join(repoRoot, 'package.json')];
  for (const folder of ['packages', 'apps', 'bodies', 'checks']) {
    const dir = path.join(repoRoot, folder);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = path.join(dir, entry.name, 'package.json');
      try {
        readFileSync(manifest);
        found.push(manifest);
      } catch {
        // A folder without a package is not a workspace package.
      }
    }
  }
  return found;
}

function directDependencies(): DirectDep[] {
  const byName = new Map<string, string>();
  for (const manifest of workspaceManifests()) {
    const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const) {
      for (const [name, version] of Object.entries(pkg[field] ?? {})) {
        if (version.startsWith('workspace:')) continue;
        const existing = byName.get(name);
        if (existing !== undefined && existing !== version) {
          throw new Error(`${name} is pinned to both ${existing} and ${version}`);
        }
        byName.set(name, version);
      }
    }
  }
  return [...byName.entries()].map(([name, version]) => ({ name, version })).sort((a, b) => a.name.localeCompare(b.name));
}

function listedDependencies(): DirectDep[] {
  const text = readFileSync(listPath, 'utf8');
  const rows: DirectDep[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\| `([^`]+)` \| ([^|]+) \|/.exec(line);
    if (!match) continue;
    rows.push({ name: match[1]!, version: match[2]!.trim() });
  }
  return rows;
}

describe('third-party list', () => {
  it('names every direct dependency and version, and nothing unused', () => {
    const direct = directDependencies();
    const listed = listedDependencies();
    expect(listed.length).toBeGreaterThan(0);

    for (const dep of direct) {
      const row = listed.find((item) => item.name === dep.name);
      expect(row, `${dep.name} is missing from THIRD_PARTY.md`).toBeDefined();
      expect(row?.version, `${dep.name} version`).toBe(dep.version);
    }

    for (const row of listed) {
      const dep = direct.find((item) => item.name === row.name);
      expect(dep, `${row.name} is listed but no longer a direct dependency`).toBeDefined();
      expect(dep?.version, `${row.name} listed version`).toBe(row.version);
    }
  });
});

import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { changeStore } from './change.js';
import type { Ctx } from './context.js';
import { PROJECT_NAME, projectScope } from './entry.js';
import { EXIT, LeeboardError } from './errors.js';
import { listProjects, type Project, writeProject } from './projects.js';
import { listEntriesWithDiagnostics, projectDir } from './store.js';

/**
 * Rename a registered project: its folder, `scope: project:<old>` on every entry in it and
 * `to: project:<old>` on every entry anywhere, whatever the status (lb writes an entry into
 * the folder its scope names, so a closed entry left behind would recreate the old folder).
 * `path` becomes the first path; the old paths stay. Ids, bodies and timestamps do not change.
 * Safe to run again after an interruption: entries already moved are left as they are.
 */
export function renameProject(ctx: Ctx, from: string, to: string, path?: string): Project {
  const fail = (message: string): never => {
    throw new LeeboardError(message, EXIT.USAGE);
  };
  return changeStore(ctx, (store) => {
    const projects = listProjects(ctx.home);
    const old = projects.find((project) => project.name === from) ?? fail(`no project named '${from}'`);
    if (projects.some((project) => project.name === to)) fail(`project '${to}' already exists`);

    const oldScope = projectScope(from);
    const newScope = projectScope(to);
    // A file lb cannot parse would be left behind and keep the old folder alive.
    const [unreadable] = listEntriesWithDiagnostics(ctx.home, [oldScope]).unreadable;
    if (unreadable) fail(`cannot rename project '${from}': unreadable entry file ${unreadable.path}; fix or remove it first`);

    // Entry scans skip dotfiles, but cleanup rejects any remaining .md name.
    const oldDir = projectDir(ctx.home, from);
    const entriesDir = join(oldDir, 'entries');
    if (existsSync(entriesDir)) {
      const hidden = readdirSync(entriesDir).find((name) => name.startsWith('.') && name.endsWith('.md'));
      if (hidden) fail(`cannot rename project '${from}': hidden Markdown file ${join(entriesDir, hidden)}; remove or rename it first`);
    }

    for (const entry of store.entries()) {
      if (entry.scope !== oldScope && entry.to !== oldScope) continue;
      const previousScope = entry.scope;
      const moved = { ...entry, scope: entry.scope === oldScope ? newScope : entry.scope };
      if (entry.to === oldScope) moved.to = newScope;
      store.save(moved, 'updated', { previousScope });
    }

    const paths = path === undefined ? old.paths : [path, ...old.paths];
    if (paths.length === 0) fail('a project needs at least one --path');
    const renamed: Project = {
      name: to,
      paths: [...new Set(paths.map((p) => resolve(p)))],
      remotes: [...new Set(old.remotes)],
    };
    writeProject(ctx.home, renamed);
    if (existsSync(entriesDir) && readdirSync(entriesDir).some((name) => name.endsWith('.md'))) {
      throw new Error(`entries are left in ${entriesDir}; nothing was removed`);
    }
    rmSync(oldDir, { recursive: true, force: true });
    return renamed;
  }, {
    ownerAction: 'project-rename',
    validate: () => {
      if (!PROJECT_NAME.test(to)) fail(`invalid project name '${to}'`);
    },
  });
}

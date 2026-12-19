import { describe, expect, it } from 'vitest';
import { EXIT } from '../src/errors.js';
import { lb, tempDir } from './helpers.js';

const env = { LEEBOARD_HARNESS: 'claude-code', LEEBOARD_SESSION: 'project-args' };
const remote = 'https://example.test/team/project.git';

describe('lb project argument validation', () => {
  async function registeredProject() {
    const home = tempDir();
    const added = await lb(home, ['project', 'add', 'old', '--path', '/work/old'], { env });
    expect(added).toMatchObject({ code: 0, err: '' });
    const list = () => lb(home, ['project', 'list', '--json'], { env });
    const before = await list();
    expect(before).toMatchObject({ code: 0, err: '' });
    expect(JSON.parse(before.out)).toEqual([{ name: 'old', paths: ['/work/old'], remotes: [] }]);
    return { home, list, before };
  }

  it.each([
    [['remove', 'old', '--remote', remote], "--remote does not apply to 'lb project remove'"],
    [['rename', 'old', 'new', '--remote', remote], "--remote does not apply to 'lb project rename'"],
    [['list', '--remote', remote], "--remote does not apply to 'lb project list'"],
    [['list', '--path', '/work/old'], "--path does not apply to 'lb project list'"],
  ])('refuses unsupported flags in %j without changing the registry', async (args, message) => {
    const { home, list, before } = await registeredProject();
    const refused = await lb(home, ['project', ...args], { env });
    expect(refused).toEqual({ code: EXIT.USAGE, out: '', err: `lb: ${message}\n` });
    expect(await list()).toEqual(before);
    if (args[0] === 'rename' || args[0] === 'remove') {
      expect(await lb(home, ['project', ...args], {
        env: { ...env, LEEBOARD_HARNESS: 'invalid-harness' },
      })).toEqual(refused);
      expect(await list()).toEqual(before);
    }
  });

  it.each([
    [['add', 'new', 'extra', '--path', '/work/new'], 'usage: lb project add <name> --path <path>'],
    [['rename', 'old', 'new', 'extra'], 'usage: lb project rename <old> <new> [--path <dir>]'],
    [['list', 'extra'], 'usage: lb project list'],
  ])('refuses extra arguments in %j without changing the registry', async (args, message) => {
    const { home, list, before } = await registeredProject();
    const refused = await lb(home, ['project', ...args], { env });
    expect(refused).toEqual({ code: EXIT.USAGE, out: '', err: `lb: ${message}\n` });
    expect(await list()).toEqual(before);
    if (args[0] === 'rename') {
      expect(await lb(home, ['project', ...args], {
        env: { ...env, LEEBOARD_HARNESS: 'invalid-harness' },
      })).toEqual(refused);
      expect(await list()).toEqual(before);
    }
  });

  it('still requires a path when adding a project', async () => {
    expect(await lb(tempDir(), ['project', 'add', 'new'], { env })).toEqual({
      code: EXIT.USAGE, out: '', err: 'lb: a project needs at least one --path\n',
    });
  });

  it('accepts repeated add paths and remotes and removes only the requested paths', async () => {
    const home = tempDir();
    const mirror = 'https://mirror.example.test/team/project.git';
    const added = await lb(home, [
      'project', 'add', 'old', '--path', '/work/one', '--path', '/work/two', '--path', '/work/three',
      '--remote', remote, '--remote', mirror, '--json',
    ], { env });
    expect(added).toMatchObject({ code: 0, err: '' });
    expect(JSON.parse(added.out)).toEqual({
      name: 'old', paths: ['/work/one', '/work/two', '/work/three'], remotes: [remote, mirror],
    });

    const removed = await lb(home, ['project', 'remove', 'old', '--path', '/work/one', '--path', '/work/two', '--json'], { env });
    const project = { name: 'old', paths: ['/work/three'], remotes: [remote, mirror] };
    expect(removed).toMatchObject({ code: 0, err: '' });
    expect(JSON.parse(removed.out)).toEqual({ project, droppedPaths: ['/work/one', '/work/two'] });
    const listed = await lb(home, ['project', 'list', '--json'], { env });
    expect(listed).toMatchObject({ code: 0, err: '' });
    expect(JSON.parse(listed.out)).toEqual([project]);
  });
});

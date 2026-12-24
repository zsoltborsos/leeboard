import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { bosunCommand } from './commands/bosun.js';
import { checkCommand } from './commands/check.js';
import { deltaCommand } from './commands/delta.js';
import { purgeCommand, PURGE_CLOSED_DESCRIPTION } from './commands/purge.js';
import { listCommand, type ReadCtx, searchCommand, showCommand } from './commands/read.js';
import { usageCommand } from './commands/usage.js';
import type { Ctx } from './context.js';
import { EXIT, LeeboardError, usageError } from './errors.js';
import { resolveIdentity } from './identity.js';
import { resolveProject } from './projects.js';
import { ok, type RunResult } from './result.js';
import { resolveHome } from './store.js';
import { appendUsage, type LookupUsageDetails } from './usage.js';

const loadWriteCommands = () => import('./commands/write.js');

const USAGE = `Usage: lb <command> [options]

  lb --version, -v                        print the installed package version
  lb brief [--cwd <dir>]                  session-start orientation
  lb delta [--cwd <dir>]                  changes since this session last looked
  lb review [--mark-seen] [--json]        owner digest; --mark-seen marks it seen
  lb check --blocks <tag> [--cwd <dir>]
                                          exit 3 for a matching active hold or an
                                          unreadable hold file in scope
  lb guard <tag> [--cwd <dir>] -- <command> [args…]
                                          exit 3 if blocked, 127 if launch fails; otherwise relay child status
  lb hooks install|remove [--cwd <dir>]
                                          manage Leeboard's Git pre-push hook
  lb usage [--since <ISO date>] [--json]  observed brief, check, show and search usage
  lb bosun [--quick] [--dry-run] [--json]
                                          deterministic store maintenance
  lb bosun --full --runner <pi|claude|codex> --model <id> [--thinking <level>]
           [--memory-root <dir>] [--timeout <minutes>] [--if-changed] [--json]
                                          LLM maintenance pass
  lb bosun --review --runner <pi|claude|codex> --model <id> [--thinking <level>]
       --decisions-to <target> [--timeout <minutes>] [--json]
                                          nightly owner review
  lb bosun --apply-replies --runner <pi|claude|codex> --model <id> [--thinking <level>]
           [--timeout <minutes>] [--json]
                                          apply new replies to the owner decisions request
  lb add <rule|reference|grant|hold|handoff|request> --title <t> [--body <text>|-] [--scope <s>]
  lb hold --title <t> --release <text> [--blocks a,b] [--until <date>]
  lb grant --title <t> --holder <who>
  lb handoff --title <t> --to <target>    also: lb request
  lb release <id> [--note <text>]
  lb ack <id> [--note <text>]
  lb close <id> [--note <text>]
  lb reply <id> --body <text>|-
  lb revoke <id> --reason <text>
  lb revise <id> [--title <t>] [--body <text>|-] [--scope <s>] [--until <d>]
           [--release <t>] [--blocks a,b] [--holder <h>] [--to <target>]
  lb supersede <old-id> --by <new-id>
  lb show <id>
  lb list [--kind k] [--scope s] [--status s|--all] [--session <id>] [--harness <name>]
       --status lapsed                    past its until date, not yet expired by Bosun
  lb search <text> [--all]                active entries only, unless --all
  lb purge <id>... [--dry-run]            delete entries for good (owner's word; not Bosun or Helmraiser)
  lb purge --closed [--days <n>] [--dry-run]
                                          ${PURGE_CLOSED_DESCRIPTION}
  lb init
  lb project add <name> --path <p> [--remote url]...
  lb project rename <old> <new> [--path <p>]
  lb project list
  lb project remove <name> [--path <p>]...
                                          unregistering is refused if entry files
                                          remain in the project, any entry is still
                                          scoped to it, or any entry still targets it
                                          with status active on disk.
                                          With --path, drop only the specified paths.
                                          --path must leave at least one registered path.

List filters on the entry author: --session and --harness combine with --kind, --scope and --status,
and list every status unless --status is given.
Targets (--to): project:<name>, session:<id>, harness:<name>, any.
Identity: --harness --session --origin, or LEEBOARD_HARNESS / LEEBOARD_SESSION,
or else CLAUDE_CODE_SESSION_ID (claude-code) / PI_SESSION_ID (pi).
Store: LEEBOARD_HOME (default ~/.leeboard). Every command accepts --json.
Ids may be abbreviated to a unique prefix, or to their four-character hash.
Exit codes: 0 success, 1 usage, 2 credential rejection, 3 check blocked, 4 unknown/ambiguous id, 5 disallowed transition, 6 not permitted.
`;

const OPTIONS = {
  json: { type: 'boolean' },
  'mark-seen': { type: 'boolean' },
  help: { type: 'boolean' },
  version: { type: 'boolean', short: 'v' },
  quick: { type: 'boolean' },
  full: { type: 'boolean' },
  review: { type: 'boolean' },
  'apply-replies': { type: 'boolean' },
  'decisions-to': { type: 'string' },
  'if-changed': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  all: { type: 'boolean' },
  closed: { type: 'boolean' },
  days: { type: 'string' },
  cwd: { type: 'string' },
  harness: { type: 'string' },
  session: { type: 'string' },
  origin: { type: 'string' },
  scope: { type: 'string' },
  title: { type: 'string' },
  body: { type: 'string' },
  release: { type: 'string' },
  blocks: { type: 'string' },
  until: { type: 'string' },
  since: { type: 'string' },
  holder: { type: 'string' },
  to: { type: 'string' },
  note: { type: 'string' },
  reason: { type: 'string' },
  by: { type: 'string' },
  kind: { type: 'string' },
  status: { type: 'string' },
  runner: { type: 'string' },
  model: { type: 'string' },
  thinking: { type: 'string' },
  'memory-root': { type: 'string' },
  timeout: { type: 'string' },
  path: { type: 'string', multiple: true },
  remote: { type: 'string', multiple: true },
} as const;

type Flag = keyof typeof OPTIONS;

/** Flags every command takes: help, output format, identity and the working directory. */
const COMMON_FLAGS: Flag[] = ['help', 'version', 'json', 'harness', 'session', 'origin', 'cwd'];
const ENTRY_FIELDS: Flag[] = ['title', 'body', 'scope', 'until', 'release', 'blocks', 'holder', 'to'];

/** The flags each command takes beyond COMMON_FLAGS; any other flag is a usage error. */
const COMMAND_FLAGS: Record<string, Flag[]> = {
  init: [],
  add: ENTRY_FIELDS,
  hold: ENTRY_FIELDS,
  grant: ENTRY_FIELDS,
  handoff: ENTRY_FIELDS,
  request: ENTRY_FIELDS,
  // revise takes --kind and --status only to refuse them with its own message.
  revise: [...ENTRY_FIELDS, 'kind', 'status'],
  release: ['note'],
  ack: ['note'],
  close: ['note'],
  reply: ['body'],
  revoke: ['reason'],
  supersede: ['by'],
  show: [],
  list: ['kind', 'scope', 'status', 'all'],
  search: ['all'],
  purge: ['closed', 'days', 'dry-run'],
  brief: [],
  delta: [],
  review: ['mark-seen'],
  check: ['blocks'],
  guard: [],
  hooks: [],
  usage: ['since'],
  bosun: ['quick', 'full', 'review', 'apply-replies', 'decisions-to', 'dry-run', 'runner', 'model', 'thinking', 'memory-root', 'timeout', 'if-changed'],
  project: ['path', 'remote'],
};

const MAX_POSITIONALS = new Map<string, number>([
  ['init', 0],
  ['hold', 0],
  ['grant', 0],
  ['handoff', 0],
  ['request', 0],
  ['list', 0],
  ['brief', 0],
  ['delta', 0],
  ['review', 0],
  ['check', 0],
  ['usage', 0],
  ['bosun', 0],
  ['add', 1],
  ['revise', 1],
  ['release', 1],
  ['ack', 1],
  ['close', 1],
  ['reply', 1],
  ['revoke', 1],
  ['supersede', 1],
  ['show', 1],
]);

function requireFlagsApply(command: string, values: Record<string, unknown>): void {
  const accepted = COMMAND_FLAGS[command];
  if (!accepted) return; // An unknown command is reported by dispatch.
  for (const flag of Object.keys(values) as Flag[]) {
    if (!COMMON_FLAGS.includes(flag) && !accepted.includes(flag)) {
      throw usageError(`--${flag} does not apply to 'lb ${command}'`);
    }
  }
}

export async function run(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<RunResult> {
  const startedAt = performance.now();
  try {
    return await dispatch(argv, env, cwd, startedAt);
  } catch (error) {
    const code = error instanceof LeeboardError ? error.exitCode : EXIT.USAGE;
    return { code, stdout: '', stderr: `lb: ${error instanceof Error ? error.message : String(error)}\n` };
  }
}

function resolveHoldCwd(cwd: string, selected: string | undefined): string {
  if (selected === undefined) return cwd;
  const path = resolve(cwd, selected);
  if (selected !== '') {
    try {
      if (statSync(path).isDirectory()) return path;
    } catch {
      // A path that cannot be checked must not select the hold scope.
    }
  }
  throw usageError(`--cwd must name an existing directory: ${JSON.stringify(selected)}`);
}

async function dispatch(argv: string[], env: NodeJS.ProcessEnv, cwd: string, startedAt: number): Promise<RunResult> {
  const { values, positionals, tokens } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, tokens: true });
  if (values.help) return ok(USAGE);
  if (values.version) {
    const { version } = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    return ok(`${version}\n`);
  }
  const [command, ...args] = positionals;
  if (!command) throw usageError('no command given (try --help)');
  requireFlagsApply(command, values);
  const max = MAX_POSITIONALS.get(command);
  if (max !== undefined && args.length > max) {
    throw usageError(`too many positional arguments for 'lb ${command}' (expected at most ${max})`);
  }

  const home = resolveHome(env);
  const readCtx: ReadCtx = { home, now: new Date() };
  const ctx = (contextCwd = values.cwd ? resolve(values.cwd) : cwd): Ctx => ({
    ...readCtx,
    cwd: contextCwd,
    identity: resolveIdentity(values, env),
  });
  const recordLookup = (details: LookupUsageDetails) => {
    try {
      const lookupCtx = ctx();
      const { project } = resolveProject(home, lookupCtx.cwd);
      appendUsage(lookupCtx, project, details, startedAt);
    } catch {
      // Caller attribution is best-effort and must not change a lookup result.
    }
  };

  switch (command) {
    case 'init':
      return (await loadWriteCommands()).initCommand(home, values);
    case 'add':
      return (await loadWriteCommands()).addCommand(ctx, args[0], values);
    case 'hold':
    case 'grant':
    case 'handoff':
    case 'request':
      return (await loadWriteCommands()).createCommand(ctx(), command, values);

    case 'revise':
      return (await loadWriteCommands()).reviseCommand(ctx, args[0], values);
    case 'release':
      return (await loadWriteCommands()).releaseCommand(ctx(), args[0], values);
    case 'ack':
      return (await loadWriteCommands()).ackCommand(ctx(), args[0], values);
    case 'close':
      return (await loadWriteCommands()).closeCommand(ctx(), args[0], values);
    case 'reply':
      return (await loadWriteCommands()).replyCommand(ctx(), args[0], values);
    case 'revoke':
      return (await loadWriteCommands()).revokeCommand(ctx(), args[0], values);
    case 'supersede':
      return (await loadWriteCommands()).supersedeCommand(ctx(), args[0], values);

    case 'show':
      return showCommand(readCtx, args[0], values, recordLookup);
    case 'list':
      return listCommand(readCtx, values);
    case 'search':
      return searchCommand(readCtx, args.join(' '), values, recordLookup);
    case 'purge':
      return purgeCommand(ctx, args, {
        closed: values.closed,
        days: values.days,
        dryRun: values['dry-run'],
        json: values.json,
      });

    case 'brief':
      return (await import('./commands/brief.js')).briefCommand(ctx(), { json: values.json }, startedAt);
    case 'delta':
      return deltaCommand(ctx(), { json: values.json });
    case 'review':
      return (await import('./commands/review.js')).reviewCommand(ctx(), { markSeen: values['mark-seen'], json: values.json });
    case 'check':
      return checkCommand(ctx(resolveHoldCwd(cwd, values.cwd)), { tag: values.blocks ?? '', json: values.json }, startedAt);
    case 'guard': {
      const separator = tokens.find((token) => token.kind === 'option-terminator');
      const tag = args[0];
      if (!separator || !tag?.trim() || !argv[separator.index + 1] ||
          tokens.filter((token) => token.kind === 'positional' && token.index < separator.index).length !== 2) {
        throw usageError('usage: lb guard <tag> [--cwd <dir>] -- <command> [args…]');
      }
      const guardCtx = ctx(resolveHoldCwd(cwd, values.cwd));
      return (await import('./commands/guard.js')).guardCommand(
        guardCtx, tag, argv[separator.index + 1]!, argv.slice(separator.index + 2), cwd, env, startedAt,
      );
    }
    case 'hooks':
      return (await import('./commands/hooks.js')).hooksCommand(values.cwd ? resolve(cwd, values.cwd) : cwd, args);
    case 'usage':
      return usageCommand(home, values);
    case 'bosun':
      return bosunCommand({ home, ctx, env, cwd }, {
        full: values.full,
        review: values.review,
        applyReplies: values['apply-replies'],
        decisionsTo: values['decisions-to'],
        quick: values.quick,
        dryRun: values['dry-run'],
        runner: values.runner,
        model: values.model,
        thinking: values.thinking,
        memoryRoot: values['memory-root'],
        timeout: values.timeout,
        ifChanged: values['if-changed'],
        json: values.json,
      });

    case 'project':
      return (await import('./commands/project.js')).projectCommand({ home, ctx }, args, values);
    default:
      throw usageError(`unknown command '${command}' (try --help)`);
  }
}

#!/usr/bin/env node
import { run } from './run.js';

const result = await run(process.argv.slice(2), process.env, process.cwd());
// A reader that stops early (`lb list | head`) closes the pipe: the command has
// already run, so drop the rest of its output and keep its exit code.
process.stdout.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code !== 'EPIPE') throw error;
});
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;

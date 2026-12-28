#!/usr/bin/env node
/**
 * The `unworn` command.
 *
 *     unworn open http://localhost:5173 --enter     open a page on the simulated headset
 *     unworn look --yaw 30                          …drive the wearer
 *     unworn screenshot --out view.png              …see the result
 *     unworn status                                 …read it as numbers
 *     unworn close
 *
 *     unworn mcp                                    the same tools as an MCP server, on stdio
 *     unworn tools                                  every tool with its arguments (--json for agents)
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  commandFirst,
  describeOptions,
  kebab,
  nearest,
  parseArguments,
  UsageError,
} from './args.js';
import { ask, defaultSession, runDaemon } from './daemon.js';
import { McpServer, serveStdio } from './mcp.js';
import { HeadsetPage } from './page.js';
import { format } from './print.js';
import { GUIDE, Toolbox, toolSpecs } from './tools.js';

declare const __UNWORN_VERSION__: string | undefined;
const VERSION = typeof __UNWORN_VERSION__ === 'string' ? __UNWORN_VERSION__ : '0.0.0-dev';

function makeToolbox(): Toolbox {
  return new Toolbox({ open: (options) => HeadsetPage.open(options) });
}

function overview(): string {
  const width = Math.max(...toolSpecs.map((t) => t.name.length));
  return [
    `unworn ${VERSION}: an AR/VR headset in software, for running WebXR pages with no headset.`,
    '',
    'Usage:',
    '  unworn open <address> [--enter]   open a page on the simulated headset (starts a browser)',
    '  unworn <tool> [options]           drive it; each prints its result as JSON',
    '  unworn close                      close the page and the browser',
    '  unworn mcp                        serve the same tools to an agent over MCP (stdio)',
    '  unworn tools [--json]             list every tool with its arguments',
    '  unworn <tool> --help              the options of one tool',
    '',
    'Tools:',
    ...toolSpecs.map((t) => `  ${t.name.padEnd(width)}  ${t.title}`),
    '',
    'Options for every tool:',
    '  --session <name>   a browser of its own under that name (or set UNWORN_SESSION). Without',
    '                     it, each project folder (the nearest with a .git or a package.json)',
    '                     has its own.',
    '  --json <object>    give the arguments as one JSON object',
    '',
    GUIDE,
  ].join('\n');
}

function toolHelp(name: string): string {
  const spec = toolSpecs.find((t) => t.name === name);
  if (!spec) return overview();
  const required = (spec.inputSchema.required ?? []).map((r) => ` <${kebab(r)}>`).join('');
  const options = describeOptions(spec.inputSchema);
  return [
    `unworn ${name}${required} [options]`,
    '',
    spec.description,
    ...(options ? ['', 'Options:', options] : []),
    ...(name === 'screenshot'
      ? [
          '  --out <file>\n      Where to write the picture. Default: unworn-screenshot.png (or .jpg).',
        ]
      : []),
    ...(name === 'record_stop'
      ? [
          '      On the command line the default is unworn-recording.webm, in the working directory.\n      A name that ends in .webp gives an animated picture.',
        ]
      : []),
  ].join('\n');
}

/** Options of the command line itself, not of any one command. */
const OWN_OPTIONS = ['session', 'out'];

async function main(words: string[]): Promise<number> {
  const [command, ...rest] = commandFirst(words, OWN_OPTIONS);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(rest[0] ? toolHelp(rest[0]) : overview());
    return 0;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    console.log(VERSION);
    return 0;
  }
  if (command === 'tools') {
    if (rest.includes('--json')) {
      console.log(
        JSON.stringify(
          toolSpecs.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
          null,
          2,
        ),
      );
    } else {
      console.log(toolSpecs.map((t) => toolHelp(t.name)).join('\n\n\n'));
    }
    return 0;
  }
  if (command === 'mcp') {
    const toolbox = makeToolbox();
    const server = new McpServer(toolbox, { name: 'unworn', title: 'Unworn', version: VERSION });
    await serveStdio(server, process.stdin, process.stdout);
    await toolbox.closeAll();
    return 0;
  }
  if (command === 'daemon') {
    const at = rest.indexOf('--session');
    await runDaemon(makeToolbox(), at === -1 ? 'default' : (rest[at + 1] ?? 'default'));
    return 0;
  }

  const spec = toolSpecs.find((t) => t.name === command || t.name === command.replace(/-/g, '_'));
  if (!spec) {
    const names = [...toolSpecs.map((t) => t.name), 'mcp', 'tools', 'help', 'version'];
    const near = nearest(command, names);
    console.error(
      `unworn: there is no command "${command}". ` +
        (near.length
          ? `Did you mean ${near.map((name) => `"${name}"`).join(' or ')}?`
          : `The commands are: ${names.join(', ')}.`) +
        ' "unworn --help" says what each does.',
    );
    return 2;
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log(toolHelp(spec.name));
    return 0;
  }
  const { args, extra } = parseArguments(spec.inputSchema, rest, OWN_OPTIONS);
  // A tool that saves a file itself is told where, as a full path: the background process
  // that runs it may have been started in another folder.
  if (spec.name === 'record_stop')
    args.out = resolve(extra.out ?? (args.out as string | undefined) ?? 'unworn-recording.webm');
  // A command that names no session belongs to the project folder it is run in.
  const named = extra.session ?? (process.env.UNWORN_SESSION || undefined);
  const own = named === undefined ? defaultSession(process.cwd()) : null;
  const answer = await ask(
    named ?? own!.name,
    { tool: spec.name, args },
    // Only "open" starts the background process: the rest need a page that is already there.
    spec.name === 'open' ? { command: [process.execPath, fileURLToPath(import.meta.url)] } : null,
    own?.folder,
  );
  if (!answer.ok) {
    console.error(`unworn: ${answer.error}`);
    return answer.usage ? 2 : 1;
  }
  let value = answer.value;
  const picture = spec.name === 'record_stop' ? undefined : answer.pictures[0];
  if (picture) {
    const file = resolve(
      extra.out ?? `unworn-screenshot.${picture.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`,
    );
    writeFileSync(file, Buffer.from(picture.data, 'base64'));
    value = { ...(value as object), file };
  }
  console.log(format(value));
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const text = error instanceof Error ? error.message : String(error);
    console.error(`unworn: ${text}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  },
);

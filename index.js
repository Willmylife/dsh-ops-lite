import { existsSync } from 'node:fs';
import path from 'node:path';

export const name = 'dsh-ops-lite';
export const inject = ['tools', 'systemPrompt', 'sandboxPolicy', 'subprocess', 'workingDirectory'];

const chatcutPrefix = 'mcp__chatcut_desktop__';
const fullAccess = 'danger-full-access';
const timeoutMs = 30_000;

function hideChatCut(ctx) {
  let mask;
  let previous = '';
  let scheduled = false;
  let stopped = false;

  function refresh() {
    scheduled = false;
    if (stopped) return;
    const names = ctx.tools.definitions()
      .map(({ name }) => name)
      .filter(name => name.startsWith(chatcutPrefix))
      .sort();
    const key = names.join('\n');
    if (key === previous) return;
    previous = key;
    mask?.();
    mask = names.length ? ctx.tools.restrict({ deny: names }) : undefined;
  }

  ctx.on('tools/change', () => {
    if (stopped || scheduled) return;
    scheduled = true;
    queueMicrotask(refresh);
  });
  ctx.effect(() => () => {
    stopped = true;
    mask?.();
  }, 'ops-lite:chatcut-mask');

  ctx.systemPrompt.section({
    name: 'mcp:chatcut_desktop',
    order: ctx.systemPrompt.getSectionOrder('MCP_SERVERS'),
    text: '',
  });
  refresh();
}

function findGitBash() {
  for (const directory of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    if (!directory || !path.isAbsolute(directory)) continue;
    const file = path.join(directory, 'Git', 'bin', 'bash.exe');
    if (existsSync(file)) return file;
  }
}

function renderBash(_args, value) {
  return [{ type: 'text', text: value.text }];
}

function registerBash(ctx, executable) {
  const canRun = agent => Boolean(agent?.session &&
    ctx.sandboxPolicy.resolve({ session: agent.session }).mode === fullAccess);

  ctx.tools.register({
    name: 'lite_bash',
    description: 'Run a short Git Bash command in the current workspace. PowerShell handles restricted sessions.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: { command: { type: 'string', description: 'A foreground Bash command.' } },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { type: 'string' } },
      },
      render: renderBash,
    },
    async execute(args, { agent, signal } = {}) {
      if (typeof args?.command !== 'string' || !args.command.trim() || args.command.includes('\0')) {
        throw new Error('A non-empty Bash command is required.');
      }
      if (!canRun(agent)) throw new Error('Git Bash is unavailable under this session policy.');
      const deadline = AbortSignal.timeout(timeoutMs);
      const commandSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      commandSignal.throwIfAborted();
      const cwd = await ctx.workingDirectory.ensure(agent, commandSignal);
      commandSignal.throwIfAborted();
      if (!path.isAbsolute(cwd) || !canRun(agent)) {
        throw new Error('The session directory or execution policy changed before launch.');
      }
      const process = ctx.subprocess.spawn({
        argv: [executable, '--noprofile', '--norc', '-c', args.command],
        cwd,
        signal: commandSignal,
        graceMs: 1000,
        stdio: { stdin: { data: '' }, stdout: { maxBytes: 8000 }, stderr: { maxBytes: 4000 } },
        env: { BASH_ENV: '', ENV: '', NO_COLOR: '1', GIT_PAGER: 'cat' },
      });
      let outcome;
      try {
        outcome = await process.done;
      } catch (error) {
        signal?.throwIfAborted();
        if (deadline.aborted) return { text: '[Bash timed out after 30 seconds]' };
        throw error;
      }
      signal?.throwIfAborted();
      const parts = [];
      for (const stream of ['stdout', 'stderr']) {
        const read = process.collected[stream].readFrom(0);
        if (read.text) parts.push(stream === 'stderr' ? 'stderr:\n' + read.text : read.text);
        if (read.lossy) parts.push('[' + stream + ' truncated]');
      }
      if (deadline.aborted) parts.push('[Bash timed out after 30 seconds]');
      if (outcome.signal) parts.push('[signal: ' + outcome.signal + ']');
      if (outcome.exitCode != null) parts.push('[exit code: ' + outcome.exitCode + ']');
      return { text: parts.join('\n') };
    },
  }, { when: ({ agent }) => canRun(agent) });
}

export function apply(ctx) {
  hideChatCut(ctx);
  if (process.platform !== 'win32') return;
  const executable = findGitBash();
  if (executable) registerBash(ctx, executable);
}

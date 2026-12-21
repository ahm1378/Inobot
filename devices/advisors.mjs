import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { advisorTools, reject, validate } from './protocol.mjs';

// Keep the remote prompt off the process command line. In particular, never
// append model-supplied values to CLI options, working paths, or shell scripts.
export function advisorInvocation(tool, prompt) {
  validate(tool, { prompt }, advisorTools);
  const content = 'Answer this question using only the supplied text. Never use tools or private information.\n\n' + prompt;
  return textInvocation(tool, content);
}

export function textInvocation(tool, content) {
  if (tool === 'claude') return {
    file: 'claude', args: ['-p', '--output-format', 'text', '--tools', '', '--disable-slash-commands',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence',
      '--setting-sources', '', '--max-turns', '1'], stdin: content,
  };
  if (!advisorTools.includes(tool)) reject();
  if (tool === 'codex') {
    const disabled = ['shell_tool', 'shell_snapshot', 'apps', 'plugins', 'hooks', 'multi_agent', 'view_image', 'memories'];
    return {
      file: 'codex',
      args: ['exec', '--sandbox', 'read-only', '--ephemeral', '--ignore-user-config', '--ignore-rules',
        '--skip-git-repo-check', '--color', 'never', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"',
        ...disabled.flatMap(key => ['--disable', key]), '-'],
      stdin: content,
    };
  }
  const settings = { toolPermission: 'strict', permissions: {
    deny: ['read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'command(*)', 'mcp(*)'],
  } };
  return {
    file: 'agy',
    args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'plan',
      '--sandbox', '--disable-slash-commands', '--settings', JSON.stringify(settings)],
    stdin: JSON.stringify({ event: 'user', message: { content } }) + '\n',
  };
}

export function invoke({ file, args, stdin }, cwd, timeout) {
  const env = {};
  for (const key of ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'CODEX_HOME']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((resolve, rejectRun) => {
    const child = execFile(file, args, {
      cwd, env, shell: false, timeout, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
    }, (error, stdout) => error ? rejectRun(error) : resolve(stdout));
    child.stdin.on('error', () => {}); // Failure is reported by the exit callback.
    child.stdin.end(stdin);
  });
}

export async function consult(tool, prompt, deadline, confirm) {
  const invocation = advisorInvocation(tool, prompt);
  if (!await confirm(`ارسال این پرسش به ${tool} با حساب این دستگاه`, prompt, deadline)) {
    reject('درخواست روی دستگاه تأیید نشد.');
  }
  const cwd = await mkdtemp(join(tmpdir(), 'device-consult-'));
  let text;
  try {
    const timeout = Math.min(90_000, deadline - Date.now());
    if (timeout <= 0) reject('مهلت درخواست تمام شد.');
    const stdout = await invoke(invocation, cwd, timeout);
    if (tool === 'antigravity') {
      const event = stdout.trim().split('\n').map(line => JSON.parse(line)).find(item => item.event === 'result');
      if (event?.result?.status === 'SUCCESS') text = event.result.response;
    } else {
      text = stdout;
    }
    if (typeof text !== 'string' || !text.trim()) reject('پاسخی دریافت نشد.');
  } catch {
    reject('مشاوره انجام نشد. نصب ابزار، ورود به حساب و نسخهٔ آن را روی دستگاه بررسی کنید.');
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
  const response = text.trim().slice(0, 6000);
  if (!await confirm('اشتراک این پاسخ با دستیار روی سرور', response, deadline)) {
    reject('اشتراک پاسخ تأیید نشد.');
  }
  return { text: response, truncated: text.trim().length > response.length };
}

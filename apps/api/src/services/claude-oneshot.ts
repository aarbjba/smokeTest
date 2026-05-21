import { spawn } from 'node:child_process';

const CLAUDE_CMD = process.env.CLAUDE_CLI ?? 'claude';

export interface ClaudeOneShotOptions {
  model?:     'haiku' | 'sonnet' | 'opus';
  timeoutMs?: number;
}

/**
 * Spawn the Claude CLI in one-shot print mode (`-p`), pipe the prompt on
 * stdin, capture stdout. Same pattern as routes/ai.ts:60-102 but extracted
 * so the autonomous classifier can reuse it.
 *
 * Resolves with stdout text. Rejects on non-zero exit (with stderr in
 * the message), spawn error, or timeout.
 */
export function runClaudeOneShot(prompt: string, opts: ClaudeOneShotOptions = {}): Promise<string> {
  const model     = opts.model ?? 'haiku';
  const timeoutMs = opts.timeoutMs ?? 60_000;

  return new Promise((resolve, reject) => {
    const child = spawn(
      CLAUDE_CMD,
      ['-p', '--model', model, '--output-format', 'text'],
      { shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    let stdout = '';
    let stderr = '';
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      reject(Object.assign(new Error('Claude call timed out'), { status: 504 }));
    }, timeoutMs);

    child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
    child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    child.on('error', (err) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      reject(Object.assign(new Error(`Claude CLI not runnable: ${err.message}`), { status: 500 }));
    });
    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (code !== 0) {
        return reject(Object.assign(
          new Error(`Claude CLI exited ${code}: ${stderr.trim() || 'no output'}`),
          { status: 502 },
        ));
      }
      resolve(stdout);
    });

    child.stdin?.end(prompt, 'utf8');
  });
}

/**
 * Extract the first balanced JSON object from a string. Claude responses
 * may include prose, fenced blocks, or trailing whitespace; this returns
 * the first {...} substring.
 */
export function extractFirstJsonObject(raw: string): string | null {
  const match = raw.match(/\{[\s\S]*\}/);
  return match ? match[0] : null;
}

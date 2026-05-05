/**
 * VB.NET verifier.
 *
 * One entry point: `verifyVbNet(code, opts?)`.
 * Hides two stages behind a single result:
 *   1. Regex lint  — flags C#-isms / non-VB tokens that survive in LLM output.
 *   2. Compile gate — runs `vbc` against a temp file when the compiler is present.
 *
 * Callers receive a flat result; they never touch the temp file, the spawn,
 * the parser, or the compiler-detection logic. The compile stage degrades
 * gracefully (`compilerMissing: true`) so tests and dev machines without the
 * .NET Framework SDK still get the regex-only verdict.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface VbRegexFlag {
  token: string;
  line: number;
  col: number;
  sample: string;
}

export interface VbCompileMessage {
  file: string;
  line: number;
  col: number;
  message: string;
  severity: 'error' | 'warning';
}

export interface VbVerifyResult {
  ok: boolean;
  regexFlags: VbRegexFlag[];
  compileErrors: VbCompileMessage[];
  /** True when `vbc` is not on PATH; `ok` then reflects regex-only verdict. */
  compilerMissing: boolean;
}

export interface VbVerifyOptions {
  /** Extra `/reference:` paths passed to vbc. */
  projectRefs?: string[];
  /** Skip the compile stage entirely. Forces `compilerMissing: false`. */
  skipCompile?: boolean;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function verifyVbNet(
  code: string,
  opts: VbVerifyOptions = {},
): Promise<VbVerifyResult> {
  const regexFlags = scanForbiddenTokens(code);

  if (opts.skipCompile) {
    return finalize(regexFlags, [], false);
  }

  const compileResult = await runCompiler(code, opts.projectRefs ?? []);
  return finalize(regexFlags, compileResult.messages, compileResult.compilerMissing);
}

function finalize(
  regexFlags: VbRegexFlag[],
  compileErrors: VbCompileMessage[],
  compilerMissing: boolean,
): VbVerifyResult {
  const hardErrors = compileErrors.filter(e => e.severity === 'error').length;
  const ok = regexFlags.length === 0 && hardErrors === 0;
  return { ok, regexFlags, compileErrors, compilerMissing };
}

// ---------------------------------------------------------------------------
// Stage 1 — regex lint
// ---------------------------------------------------------------------------

interface ForbiddenRule {
  /** Token name reported back to caller. */
  token: string;
  /** Anchored at line/col positions of the *cleaned* source (string/comment-stripped). */
  pattern: RegExp;
  /** If true, match the whole-line variant (status `;\s*$`, etc.). */
  perLine?: boolean;
}

/**
 * VB.NET vs C#: the LLM frequently emits C# habits (var/=>/??/braces/// comments).
 * The compile stage catches them too, but flagging by name yields a clearer
 * fix-up prompt and works without `vbc`. Whole-line scans run on the cleaned
 * lines so trailing semicolons inside strings don't false-positive.
 */
const FORBIDDEN_RULES: ForbiddenRule[] = [
  { token: 'var',                pattern: /\bvar\b/g },
  { token: '=>',                 pattern: /=>/g },
  { token: '??',                 pattern: /\?\?/g },
  // Trailing `;` either at EOL or right before a `//` comment — both are C#-isms.
  { token: '; (line trailing)',  pattern: /;\s*(?:\/\/|$)/, perLine: true },
  { token: '{',                  pattern: /\{/g },
  { token: '}',                  pattern: /\}/g },
  { token: 'new()',              pattern: /\bnew\s*\(\s*\)/g },
  { token: 'void',               pattern: /\bvoid\b/g },
  { token: 'C#-style class',     pattern: /\bpublic\s+class\s+\w+\s*\{/g },
  { token: '// comment',         pattern: /\/\//g },
  { token: '/* */ comment open', pattern: /\/\*/g },
  { token: '/* */ comment close',pattern: /\*\//g },
];

function scanForbiddenTokens(code: string): VbRegexFlag[] {
  const cleanedLines = stripStringsAndComments(code);
  const flags: VbRegexFlag[] = [];

  for (let i = 0; i < cleanedLines.length; i++) {
    const line = cleanedLines[i];
    if (!line) continue;

    for (const rule of FORBIDDEN_RULES) {
      if (rule.perLine) {
        const m = rule.pattern.exec(line);
        if (m) {
          flags.push({
            token: rule.token,
            line: i + 1,
            col: (m.index ?? 0) + 1,
            sample: line.trim().slice(0, 120),
          });
        }
        continue;
      }
      // Reset stateful global regex between lines.
      rule.pattern.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.pattern.exec(line)) !== null) {
        flags.push({
          token: rule.token,
          line: i + 1,
          col: m.index + 1,
          sample: line.trim().slice(0, 120),
        });
        if (m.index === rule.pattern.lastIndex) rule.pattern.lastIndex++;
      }
    }
  }
  return flags;
}

/**
 * Replace string contents and VB `'` line comments with spaces so positions
 * inside cleaned lines still map to original columns. We keep newlines.
 *
 * VB strings: double-quoted; `""` is an escaped quote. C-style `/* * /`
 * sequences are *not* stripped here — they are forbidden tokens that the
 * caller wants flagged.
 */
function stripStringsAndComments(code: string): string[] {
  const out: string[] = [];
  const lines = code.split(/\r?\n/);

  for (const raw of lines) {
    let cleaned = '';
    let inString = false;
    let i = 0;
    while (i < raw.length) {
      const ch = raw[i];

      if (inString) {
        if (ch === '"') {
          // VB escapes a quote by doubling it.
          if (raw[i + 1] === '"') {
            cleaned += '  ';
            i += 2;
            continue;
          }
          inString = false;
          cleaned += '"';
          i++;
          continue;
        }
        cleaned += ' ';
        i++;
        continue;
      }

      if (ch === '"') {
        inString = true;
        cleaned += '"';
        i++;
        continue;
      }

      // VB single-quote line comment — drop the rest of the line.
      if (ch === "'") {
        cleaned += ' '.repeat(raw.length - i);
        break;
      }

      cleaned += ch;
      i++;
    }
    out.push(cleaned);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Stage 2 — compile gate
// ---------------------------------------------------------------------------

interface CompileOutcome {
  messages: VbCompileMessage[];
  compilerMissing: boolean;
}

async function runCompiler(code: string, projectRefs: string[]): Promise<CompileOutcome> {
  const present = await hasVbc();
  if (!present) {
    return { messages: [], compilerMissing: true };
  }

  const dir = await mkdtemp(join(tmpdir(), 'vbverify-'));
  const srcFile = join(dir, `${randomUUID()}.vb`);
  const outFile = join(dir, `${randomUUID()}.dll`);
  try {
    await writeFile(srcFile, code, 'utf8');
    const args = ['/t:library', '/nologo', `/out:${outFile}`, srcFile];
    for (const ref of projectRefs) args.push(`/reference:${ref}`);
    const { stdout, stderr } = await runProcess('vbc', args);
    return { messages: parseVbcOutput(stdout + '\n' + stderr), compilerMissing: false };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const VBC_LINE = /(?:^|\s)(.+?)\((\d+),(\d+)\)\s*:\s*(error|warning)\s+BC\d+:\s*(.+)$/;

function parseVbcOutput(text: string): VbCompileMessage[] {
  const messages: VbCompileMessage[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = VBC_LINE.exec(line);
    if (!m) continue;
    messages.push({
      file: m[1].trim(),
      line: Number(m[2]),
      col: Number(m[3]),
      severity: m[4] === 'error' ? 'error' : 'warning',
      message: m[5].trim(),
    });
  }
  return messages;
}

// ---------------------------------------------------------------------------
// Tiny process helpers (kept local so this file stays the boundary)
// ---------------------------------------------------------------------------

async function hasVbc(): Promise<boolean> {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  try {
    const { code } = await runProcess(probe, ['vbc']);
    return code === 0;
  } catch {
    return false;
  }
}

interface ProcessResult { code: number; stdout: string; stderr: string }

function runProcess(cmd: string, args: string[]): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { shell: false });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', () => resolve({ code: 127, stdout, stderr }));
    child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

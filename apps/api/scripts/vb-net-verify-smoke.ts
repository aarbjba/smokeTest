/**
 * Smoke test for `verifyVbNet`.
 *
 * Run from the worktree root:
 *   npx tsx apps/api/scripts/vb-net-verify-smoke.ts
 *
 * Three cases:
 *   1. Clean VB           — ok=true, no flags, compile skipped.
 *   2. C#-flavored mess   — ok=false, multiple regex flags.
 *   3. compilerMissing path runs cleanly via skipCompile.
 */

import { verifyVbNet } from '../src/services/vb-net-verify.js';

interface Case {
  name: string;
  code: string;
  expectOk: boolean;
  expectFlagAtLeast: number;
}

const CASES: Case[] = [
  {
    name: 'clean VB snippet',
    code: 'Dim x As Integer = 1\nMessageBox.Show("hi")',
    expectOk: true,
    expectFlagAtLeast: 0,
  },
  {
    name: 'C#-style mess',
    code: 'var x = 1; // bad',
    expectOk: false,
    expectFlagAtLeast: 3, // var, ; trailing, // comment
  },
  {
    name: 'skipCompile path with clean code',
    code: 'Dim y As String = "ok"',
    expectOk: true,
    expectFlagAtLeast: 0,
  },
];

let failed = 0;
for (const c of CASES) {
  const res = await verifyVbNet(c.code, { skipCompile: true });
  const okMatches = res.ok === c.expectOk;
  const enoughFlags = res.regexFlags.length >= c.expectFlagAtLeast;
  const pass = okMatches && enoughFlags;
  if (!pass) failed++;

  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${c.name}`);
  console.log(`        ok=${res.ok} (expected ${c.expectOk})`);
  console.log(`        regexFlags=${res.regexFlags.length} (expected >= ${c.expectFlagAtLeast})`);
  if (res.regexFlags.length > 0) {
    for (const f of res.regexFlags) {
      console.log(`          - ${f.token} @ ${f.line}:${f.col}  "${f.sample}"`);
    }
  }
  console.log(`        compilerMissing=${res.compilerMissing} compileErrors=${res.compileErrors.length}`);
}

if (failed > 0) {
  console.error(`\n${failed} case(s) failed`);
  process.exit(1);
}
console.log('\nAll cases passed.');

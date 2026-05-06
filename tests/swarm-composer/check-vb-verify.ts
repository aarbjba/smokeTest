import { verifyVbNet } from '../../apps/api/src/services/vb-net-verify.js';

async function main() {
  const bad = await verifyVbNet('var x = 1; // not VB.NET', { skipCompile: true });
  const good = await verifyVbNet('Dim x As Integer = 1\nMessageBox.Show("hi")', { skipCompile: true });

  process.stdout.write(JSON.stringify({
    badFlags: bad.regexFlags?.length ?? 0,
    goodFlags: good.regexFlags?.length ?? 0,
  }));
}

main();

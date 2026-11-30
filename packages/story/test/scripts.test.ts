// The scripts under scripts/ only run against a browser and a bundle, so a name they use but never
// define would surface only in the middle of a long render. The type checker finds such names
// without running anything.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
/** "Cannot find name 'x'" and "Cannot find name 'x'. Did you mean 'y'?". */
const UNKNOWN_NAME = new Set([2304, 2552]);

test('every script defines or imports each name it uses', () => {
  const files = fs.readdirSync(SCRIPTS).filter((f) => f.endsWith('.mjs')).map((f) => path.join(SCRIPTS, f));
  assert.ok(files.length > 0, 'the scripts folder holds scripts');
  const program = ts.createProgram(files, {allowJs: true, checkJs: true, noEmit: true, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, target: ts.ScriptTarget.ES2022, skipLibCheck: true, types: ['node']});
  const unknown = files.flatMap((file) =>
    program
      .getSemanticDiagnostics(program.getSourceFile(file))
      .filter((d) => UNKNOWN_NAME.has(d.code))
      .map((d) => `${path.basename(file)}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`),
  );
  assert.deepEqual(unknown, []);
});

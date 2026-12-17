import fs from 'node:fs';
import vm from 'node:vm';
vm.runInThisContext(fs.readFileSync(new URL('../src/engine.js', import.meta.url), 'utf8'));
export default globalThis.BMEngine;

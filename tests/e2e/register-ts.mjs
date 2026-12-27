import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith('file://') && url.endsWith('.ts')) {
      const filename = fileURLToPath(url);
      const rel = path.relative(projectRoot, filename);
      const isInsideProject = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
      const isInNodeModules = rel.split(path.sep).includes('node_modules');
      if (isInsideProject && !isInNodeModules) {
        const source = fs.readFileSync(filename, 'utf8');
        const { outputText } = ts.transpileModule(source, {
          fileName: filename,
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            esModuleInterop: true,
          },
        });
        return { format: 'commonjs', source: outputText, shortCircuit: true };
      }
    }
    return nextLoad(url, context);
  },
});

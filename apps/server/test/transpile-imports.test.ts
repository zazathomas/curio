/**
 * Regression tests for source-level import validation (services/transpile.ts): import-like
 * text inside string and template literals is ignored, while real bare or unresolved imports
 * still fail with file, line and column.
 */

import { describe, expect, it } from 'vitest';
import { transpile, type TranspileResult } from '../src/services/transpile.js';

function expectFailure(result: TranspileResult): Exclude<TranspileResult, { ok: true }> {
  if (result.ok) throw new Error(`expected transpile failure, got: ${result.js}`);
  return result;
}

const APP = 'export default function App() {\n  return <i />;\n}\n';

describe('import-like text inside literals is not an import', () => {
  it('accepts string literals containing import() and import statements', async () => {
    const content = [
      `const warning = "import('fs') is not available";`,
      `const example = '; import x from "left-pad"; export { y } from "axios"; import("path")';`,
      `const escaped = 'it\\'s import(\\'fs\\')';`,
      `const mixed = '"import(\\'fs\\')"' + '\\'import("path")\\'';`,
      'export default () => <p>{warning}{example}{escaped}{mixed}</p>;',
    ].join('\n');

    const result = await transpile({ content });
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.js).toContain("import('fs') is not available");
  });

  it('accepts template literals, including multi-line and nested ones', async () => {
    const content = [
      "const snippet = `import('fs')`;",
      'const multiLine = `',
      `use import('fs') at your own risk`,
      `import fs from 'fs';`,
      `export { x } from './missing';`,
      '`;',
      'const nested = `outer ${`inner import(\'fs\')`} ${`and ${\'import("path")\'}`} end`;',
      "const commented = `${/* import('fs') */ 'ok'}`;",
      'export default () => <p>{snippet}{multiLine}{nested}{commented}</p>;',
    ].join('\n');

    expect(await transpile({ content })).toMatchObject({ ok: true });
  });

  it('accepts import-like text inside comments', async () => {
    const content = [
      "// import fs from 'fs';",
      "/* import('fs') */",
      "const s = 'x'; // import('path')",
      APP,
    ].join('\n');

    expect(await transpile({ content })).toMatchObject({ ok: true });
  });

  it('keeps allowing import type and vendored specifiers', async () => {
    const content = [
      "import type { AxiosInstance } from 'axios';",
      "import { Activity } from 'lucide-react';",
      "export type { Note } from './notes';",
      "const note = 'import x from \"left-pad\"';",
      'export default () => <div><Activity />{note}</div>;',
    ].join('\n');

    expect(await transpile({ content })).toMatchObject({ ok: true });
  });
});

describe('real imports still fail with file, line and column', () => {
  it('rejects an unused bare import after literal-heavy code, pointing at the keyword', async () => {
    const banner = 'const banner = `\n  Use import(\'fs\') at your own risk\n`;';
    const content = [
      "import { useState } from 'react';",
      `const note = "import('fs')";`,
      banner,
      '  import fs from \'fs\';',
      'export default () => <i />;',
    ].join('\n');
    const fsLine = 6;

    const result = expectFailure(await transpile({ content }));
    expect(result).toMatchObject({ error: 'transpile_failed', file: 'App.tsx', line: fsLine, column: 3 });
    expect(result.message).toContain(`App.tsx:${fsLine}:3: Unsupported bare import "fs"`);
    expect(result.message).toContain('lucide-react');
    expect(result.snippet).toBe("  import fs from 'fs';");
  });

  it('rejects a side-effect bare import and a bare re-export', async () => {
    const sideEffect = expectFailure(await transpile({ content: "import 'left-pad';\n" + APP }));
    expect(sideEffect).toMatchObject({ file: 'App.tsx', line: 1, column: 1 });
    expect(sideEffect.message).toContain('Unsupported bare import "left-pad"');

    const reExport = expectFailure(
      await transpile({ content: "export { a, b as c } from 'axios';\n" + APP }),
    );
    expect(reExport).toMatchObject({ file: 'App.tsx', line: 1, column: 1 });
    expect(reExport.message).toContain('Unsupported bare import "axios"');
  });

  it('rejects an unresolved relative import in a single file', async () => {
    const content = "const help = './missing';\nimport { x } from './missing';\n" + APP;

    const result = expectFailure(await transpile({ content }));
    expect(result).toMatchObject({ file: 'App.tsx', line: 2, column: 1 });
    expect(result.message).toContain('App.tsx:2:1: Unresolved relative import "./missing"');
  });

  it('still rejects a dynamic import inside a template expression', async () => {
    const content = "const load = () => `${import('fs')}`;\n" + APP;

    const result = expectFailure(await transpile({ content }));
    expect(result).toMatchObject({ file: 'App.tsx', line: 1 });
    expect(result.message).toContain('Unsupported bare import "fs"');
    expect(result.column).toBe(content.indexOf('import(') + 1);
  });

  it('no longer lets comment markers inside a string hide an import on the same line', async () => {
    const content = 'const url = "https://example.com/x"; import fs from \'fs\';\n' + APP;

    const result = expectFailure(await transpile({ content }));
    expect(result).toMatchObject({ file: 'App.tsx', line: 1 });
    expect(result.message).toContain('Unsupported bare import "fs"');
    expect(result.column).toBe(content.indexOf('import fs') + 1);
  });
});

describe('multi-file bundles', () => {
  const app = "import { help } from './help';\nexport default () => <p>{help}</p>;\n";

  it('accepts import-like text inside literals in bundle files', async () => {
    const result = await transpile({
      files: {
        'App.tsx': app,
        'help.ts': [
          "export const help = \"import('fs')\" + `import x from 'left-pad'`;",
          "export const more = `a ${'import(\"path\")'} b`;",
        ].join('\n'),
      },
    });
    expect(result).toMatchObject({ ok: true });
  });

  it('rejects an unused bare import in a secondary file with its file, line and column', async () => {
    const result = expectFailure(
      await transpile({
        files: {
          'App.tsx': app,
          'help.ts': [
            "const note = 'import(\"left-pad\") is fine';",
            "  import path from 'path';",
            "export const help = note;",
          ].join('\n'),
        },
      }),
    );
    expect(result).toMatchObject({ error: 'transpile_failed', file: 'help.ts', line: 2, column: 3 });
    expect(result.message).toContain('help.ts:2:3: Unsupported bare import "path"');
  });

  it('rejects an unresolved relative import in a bundle file', async () => {
    const result = expectFailure(
      await transpile({
        files: {
          'App.tsx': app,
          'help.ts': "export const help = `./missing`;\nexport { x } from './missing';\n",
        },
      }),
    );
    expect(result).toMatchObject({ file: 'help.ts', line: 2, column: 1 });
    expect(result.message).toContain('Unresolved relative import "./missing"');
  });
});

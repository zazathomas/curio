import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../test-pg.sh', import.meta.url));
let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'curio-pg-gate-'));
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
printf '%s\\n' "$1" >> "$TRACE"
case "$1" in
  info) exit "\${DOCKER_EXIT:-0}" ;;
  run) test -n "$POSTGRES_PASSWORD" && echo fixture-container ;;
  port) echo '127.0.0.1:55678' ;;
  exec|rm) test "$2" = fixture-container || test "$3" = fixture-container ;;
  *) exit 99 ;;
esac
`, { mode: 0o700 });
  writeFileSync(join(dir, 'pnpm'), `#!/bin/sh
case "$TEST_DATABASE_URL" in
  postgresql://curio:*@127.0.0.1:55678/curio_test) echo pg-test >> "$TRACE"; exit 7 ;;
  *) exit 98 ;;
esac
`, { mode: 0o700 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function run(args, extra = {}) {
  return spawnSync('bash', [script, ...args], { encoding: 'utf8', env: {
    ...process.env, PATH: `${dir}:${process.env.PATH}`, TRACE: join(dir, 'trace'), TEST_DATABASE_URL: 'never-use-this', ...extra,
  } });
}
it('preflights Docker without allocating a database or starting tests', () => {
  expect(run(['--preflight']).status).toBe(0);
  expect(run(['--preflight'], { DOCKER_EXIT: '1' }).status).toBe(78);
  expect(readFileSync(join(dir, 'trace'), 'utf8')).toBe('info\ninfo\n');
});
it('uses only the disposable database and cleans it up without swallowing a failing suite', () => {
  expect(run([]).status).toBe(7);
  expect(readFileSync(join(dir, 'trace'), 'utf8')).toBe('info\nrun\nport\nexec\npg-test\nrm\n');
});

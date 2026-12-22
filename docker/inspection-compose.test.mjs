// Offline Compose preflight. Use no real credentials, checkout .env or Docker daemon.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const placeholders = {
  POSTGRES_PASSWORD: 'compose-test-owner',
  POSTGRES_APP_PASSWORD: 'compose-test-app',
  SESSION_SECRET: 'compose-test-session-secret-not-for-deployment',
};
const flags = ['INSPECTION_ENABLED', 'INSPECTION_STORE_SUMMARIES', 'INSPECTION_AUTO_PUBLISH'];
const queue = '/data/inspection-queue';

for (const file of ['docker-compose.yml', 'docker-compose.sqlite.yml', 'docker-compose.dev.yml']) {
  for (const enabled of [false, true]) {
    test(`${file}: credential guards and inspection profile=${enabled}`, () => {
      const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...placeholders };
      if (enabled) for (const flag of flags) env[flag] = 'true';
      const render = (environment) => spawnSync('docker', [
        'compose', '--env-file', '/dev/null', '-f', file, ...(enabled ? ['--profile', 'inspection'] : []),
        'config', '--format', 'json',
      ], { cwd: new URL('../', import.meta.url), env: environment, encoding: 'utf8' });
      const result = render(env);
      assert.equal(result.status, 0, result.stderr);
      const { services } = JSON.parse(result.stdout);
      for (const flag of flags) assert.equal(services.app.environment[flag], String(enabled));
      const worker = services['inspection-worker'];
      if (enabled) {
        for (const key of [...flags, ...Object.keys(placeholders), 'DATABASE_URL', 'SQLITE_PATH']) {
          assert.ok(!(key in worker.environment));
        }
        // Preserve the image's dumb-init entrypoint (also checked as PID 1 by the smoke job).
        assert.equal(worker.entrypoint ?? null, null);
        assert.deepEqual(worker.command, ['node', '/app/inspection-worker/dist/index.js', '--queue', queue]);
        assert.equal(worker.volumes.length, 1);
        const mount = worker.volumes[0];
        assert.equal(mount.type, 'volume');
        assert.equal(mount.source, 'curio-inspection-queue');
        assert.equal(mount.target, queue);
        assert.deepEqual(services.app.volumes.find((v) => v.target === queue), mount);
        assert.notEqual(services.app.volumes.find((v) => v.target === '/data').source, mount.source);
      } else assert.equal(worker, undefined);
      const required = file === 'docker-compose.yml' ? Object.keys(placeholders)
        : file === 'docker-compose.sqlite.yml' ? ['SESSION_SECRET'] : [];
      for (const key of required) {
        const missing = { ...env };
        delete missing[key];
        const failure = render(missing);
        assert.notEqual(failure.status, 0);
        assert.match(failure.stderr, new RegExp(key));
      }
    });
  }
}

/**
 * Preloaded only in the disposable job process, before Playwright or the job entry.
 * Playwright requests a new POSIX session for Chromium. Keep that launch in the
 * supervisor-owned job group instead: there is no spawn/PID-report race if Node
 * crashes or is killed during launch. Do not change browser sandbox options.
 */
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

// A detached job survives a supervisor crash. Keep an independent observer in
// the same group, before executing any job code. Even a stopped Node child or
// hung renderer cannot prevent the observer from noticing the pipe closing.
// Group identity is pinned by membership, never supplied by a workspace file.
const guardian = childProcess.spawn(process.execPath, ['-e', `
  const group = Number(process.argv[1]);
  const stop = () => process.kill(-group, 'SIGKILL');
  process.stdin.on('end', stop).on('error', stop).resume();
`, String(process.pid)], { stdio: [3, 'ignore', 'ignore'], detached: false });
guardian.once('error', () => process.kill(-process.pid, 'SIGKILL'));
guardian.once('exit', () => process.kill(-process.pid, 'SIGKILL'));
guardian.unref();

childProcess.spawn = new Proxy(childProcess.spawn, {
  apply(spawn, receiver, args) {
    const index = Array.isArray(args[1]) ? 2 : 1;
    const options = args[index];
    if (options?.detached) args[index] = { ...options, detached: false };
    return Reflect.apply(spawn, receiver, args);
  },
});
syncBuiltinESMExports();

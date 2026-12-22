/**
 * Preloaded only in the disposable job process, before Playwright or the job entry.
 * Playwright requests a new POSIX session for Chromium. Keep that launch in the
 * supervisor-owned job group instead: there is no spawn/PID-report race if Node
 * crashes or is killed during launch. Do not change browser sandbox options.
 */
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

childProcess.spawn = new Proxy(childProcess.spawn, {
  apply(spawn, receiver, args) {
    const index = Array.isArray(args[1]) ? 2 : 1;
    const options = args[index];
    if (options?.detached) args[index] = { ...options, detached: false };
    return Reflect.apply(spawn, receiver, args);
  },
});
syncBuiltinESMExports();

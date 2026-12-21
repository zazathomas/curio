// Test-only preload for the spawned inspection worker process: the worker's idle polling
// timer is unref'd, so a standalone queue process would otherwise exit when the queue is
// empty. This ref'd handle keeps the real worker daemon alive between jobs until SIGTERM.
setInterval(() => {}, 2 ** 31 - 1);

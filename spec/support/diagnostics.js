/**
 * Copyright (c) 2026, lumine-code (MIT License).
 */

// ConPTY workers inherit --require. Their lifecycle belongs to the code
// under test and must not register hooks or write host diagnostics.
if (!require('node:worker_threads').isMainThread) return;
const fs = require('node:fs');
const { beforeEach, afterEach } = require('node:test');
let activeSpec = null;

function record(event, details) {
  const line = JSON.stringify({ time: new Date().toISOString(), pid: process.pid, event, ...details }) + '\n';
  if (process.env.NODE_PTY_TEST_TRACE) {
    fs.appendFileSync(process.env.NODE_PTY_TEST_TRACE, line);
  }
  fs.writeSync(1, `\n[node-pty:test] ${line}`);
}

beforeEach(t => {
  activeSpec = t.fullName;
  record('specStarted', { spec: activeSpec });
});
afterEach(t => {
  record('specDone', { spec: t.fullName, passed: t.passed, error: t.error?.stack });
  activeSpec = null;
});

// These listeners observe failure without handling or swallowing it. A native
// termination may bypass them, leaving specStarted as the last durable event.
process.on('uncaughtExceptionMonitor', error => {
  record('uncaughtException', { spec: activeSpec, message: error.message, stack: error.stack });
});
process.on('exit', code => {
  record('exit', { code, spec: activeSpec });
});

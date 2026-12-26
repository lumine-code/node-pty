/**
 * Copyright (c) 2026, lumine-code (MIT License).
 */

import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { execFile } from 'child_process';
import * as path from 'path';

const INDEX = path.join(__dirname, 'index.js');
const SHELL = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
const ITERATIONS = 10;

// Guards the invariant that shutting down with a live pty just exits.
//
// The exit-callback thread calls ThreadSafeFunction.BlockingCall as the
// environment is going away. Upstream answered several of the resulting
// statuses with Napi::Error::Fatal, which aborts the whole process -- no
// exception, no message. This exercise reliably produces the napi_closing
// status, which upstream already handled, so it does NOT by itself reproduce
// that abort; the fatal statuses need a narrower race (the environment dying
// between a successful BlockingCall and its Release). It is kept as a cheap
// guard on the shutdown path, not as a reproducer.
describe('Environment teardown', () => {
  it('should exit cleanly when a pty is still alive', function (t, done): void {

    const isWindows = process.platform === 'win32';
    const script = [
      `const pty = require(${JSON.stringify(INDEX)});`,
      `const p = pty.spawn(${JSON.stringify(SHELL)}, ${JSON.stringify(isWindows ? ['/d', '/q'] : [])}, { cols: 80, rows: 30 });`,
      // Kill the shell and exit immediately, so the exit-callback thread races
      // the environment shutting down.
      `const close = () => { p.kill(); process.exit(0); };`,
      // On Windows spawn has only prepared the pipes until this event.
      isWindows ? `p._socket.once('ready_datapipe', () => {
        if (!p.pid) throw new Error('No shell at readiness');
        close();
      });` : `close();`
    ].join('\n');
    const options = isWindows ? { timeout: 10000, windowsHide: true } : {};

    let remaining = ITERATIONS;

    const runOnce = (): void => {
      execFile(process.execPath, ['-e', script], options, (err, stdout, stderr) => {
        if (err) {
          const detail = (err as NodeJS.ErrnoException & { code?: number | string, signal?: string });
          done(new Error(
            `child exited abnormally (code=${detail.code}, signal=${detail.signal}): ${String(stderr).trim()}`
          ));
          return;
        }
        assert.ok(
          !/FATAL ERROR/.test(String(stderr)),
          `child reported a fatal error: ${String(stderr).trim()}`
        );
        if (--remaining === 0) {
          done();
          return;
        }
        runOnce();
      });
    };

    runOnce();
  });
});

if (process.platform === 'win32') {
  [false, true].forEach(useConptyDll => {
    describe(`Windows process cleanup (useConptyDll = ${useConptyDll})`, () => {
      const UTILS = path.join(__dirname, 'utils.js');

      function assertNaturalShutdown(script: string, done: (error?: Error) => void): void {
        // Let Node exit on its own: forcing process.exit would conceal leaked
        // ConPTY output workers and their referenced MessagePorts.
        execFile(process.execPath, ['-e', script], { timeout: 10000, windowsHide: true }, (err, stdout, stderr) => {
          if (err) {
            done(new Error(`PTY cleanup did not finish naturally: ${err.message}\nstdout: ${stdout}\nstderr: ${stderr}`));
            return;
          }
          assert.ok(String(stdout).includes('cleanup-complete'), String(stdout));
          done();
        });
      }

      function assertConnectedShutdown(commandLine: string, closeOnData: boolean, done: (error?: Error) => void): void {
        const script = [
          `const assert = require('node:assert/strict');`,
          `const pty = require(${JSON.stringify(INDEX)});`,
          `const p = pty.spawn('cmd.exe', ${JSON.stringify(commandLine)}, { cols: 80, rows: 30, useConptyDll: ${useConptyDll} });`,
          `let output = '', closed = false, exits = 0;`,
          `p.onData(data => { output += data; if (${closeOnData} && !closed) { closed = true; p.kill(); p.kill(); } });`,
          `p.onExit(({exitCode}) => {`,
          `  assert.equal(++exits, 1);`,
          closeOnData ? `  assert.equal(typeof exitCode, 'number');` : `  assert.equal(exitCode, 37); assert.ok(output.includes('cleanup-final-marker'), output);`,
          `  console.log('cleanup-complete');`,
          `});`
        ].join('\n');
        assertNaturalShutdown(script, done);
      }

      it('releases output workers after natural completion without losing final output', (t, done) => {
        assertConnectedShutdown('/d /c echo cleanup-final-marker & exit /b 37', false, done);
      });

      it('releases output workers after closing a connected terminal', (t, done) => {
        assertConnectedShutdown('/d /q', true, done);
      });

      it('cancels spawning and releases the worker when killed or destroyed before connection', (t, done) => {
        const script = [
          `const assert = require('node:assert/strict');`,
          `const pty = require(${JSON.stringify(INDEX)});`,
          `const native = require(${JSON.stringify(UTILS)}).loadNativeModule('conpty').module;`,
          `let attempts = 0;`,
          // A regression may reach connect, but this fixture cannot start a shell.
          `native.connect = () => { ++attempts; throw new Error('unexpected connection'); };`,
          `const verify = ['kill', 'destroy'].map(method => {`,
          `  const p = pty.spawn('cmd.exe', '/d /q', { useConptyDll: ${useConptyDll} });`,
          `  let exits = 0, output = '';`,
          `  p.onData(data => { output += data; });`,
          `  p.onExit(({exitCode}) => { ++exits; assert.equal(exitCode, 0); });`,
          `  assert.equal(p.pid, 0);`,
          `  p.write('echo queued-before-close\\r');`,
          `  p[method]();`,
          `  p[method]();`,
          `  return () => { assert.equal(exits, 1, method); assert.equal(p.pid, 0); assert.equal(output, ''); };`,
          `});`,
          `process.on('exit', () => {`,
          `  assert.equal(attempts, 0);`,
          `  verify.forEach(check => check());`,
          `  console.log('cleanup-complete');`,
          `});`
        ].join('\n');
        assertNaturalShutdown(script, done);
      });

      it('discards queued input when closed after connection but before receiving output', (t, done) => {
        const script = [
          `const assert = require('node:assert/strict');`,
          `const pty = require(${JSON.stringify(INDEX)});`,
          `const p = pty.spawn('cmd.exe', '/d /q', { useConptyDll: ${useConptyDll} });`,
          `let connected = false, writes = 0, exits = 0, outputEvents = 0;`,
          `p._agent.inSocket.write = () => { ++writes; return true; };`,
          `p.onData(() => { ++outputEvents; });`,
          `p.onExit(({exitCode}) => { ++exits; assert.equal(typeof exitCode, 'number'); });`,
          `p.pause();`,
          `p.write('echo queued-before-close\\r');`,
          `p._socket.once('ready_datapipe', () => {`,
          `  connected = true;`,
          `  assert.ok(p.pid > 0);`,
          `  assert.equal(outputEvents, 0);`,
          `  p.kill();`,
          `  p.kill();`,
          `  p.resume();`,
          `});`,
          `process.on('exit', () => {`,
          `  assert.equal(connected, true);`,
          `  assert.equal(writes, 0);`,
          `  assert.equal(exits, 1);`,
          `  console.log('cleanup-complete');`,
          `});`
        ].join('\n');
        assertNaturalShutdown(script, done);
      });
    });
  });
}

/**
 * Copyright (c) 2017, Daniel Imms (MIT License).
 * Copyright (c) 2018, Microsoft Corporation (MIT License).
 */

import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Socket } from 'net';
import { EventEmitter2, IEvent } from './eventEmitter2';
import { argsToCommandLine, IWindowsPtyAgentOptions, WindowsPtyAgent } from './windowsPtyAgent';
import { IConoutConnection } from './windowsConoutConnection';
import { loadNativeModule } from './utils';
import { pollUntil } from './testUtils.test';

function check(file: string, args: string | string[], expected: string): void {
  assert.equal(argsToCommandLine(file, args), expected);
}

class TestConoutConnection implements IConoutConnection {
  private readonly _onReady = new EventEmitter2<void>();
  public get onReady(): IEvent<void> { return this._onReady.event; }

  private readonly _onError = new EventEmitter2<Error>();
  public get onError(): IEvent<Error> { return this._onError.event; }

  public connectSocketCallCount = 0;
  public isDisposed = false;

  public connectSocket(socket: Socket): void {
    void socket;
    this.connectSocketCallCount++;
  }

  public dispose(): void {
    this.isDisposed = true;
  }

  public fireReady(): void {
    this._onReady.fire();
  }

  public fireError(error: Error): void {
    this._onError.fire(error);
  }
}

function createTestAgentOptions(connection: IConoutConnection, connectionTimeout: number): IWindowsPtyAgentOptions {
  return {
    connectionTimeout,
    conoutConnectionFactory: () => connection
  };
}

if (process.platform === 'win32') {
  describe('argsToCommandLine', () => {
    describe('Plain strings', () => {
      it('doesn\'t quote plain string', () => {
        check('asdf', [], 'asdf');
      });
      it('doesn\'t escape backslashes', () => {
        check('\\asdf\\qwer\\', [], '\\asdf\\qwer\\');
      });
      it('doesn\'t escape multiple backslashes', () => {
        check('asdf\\\\qwer', [], 'asdf\\\\qwer');
      });
      it('adds backslashes before quotes', () => {
        check('"asdf"qwer"', [], '\\"asdf\\"qwer\\"');
      });
      it('escapes backslashes before quotes', () => {
        check('asdf\\"qwer', [], 'asdf\\\\\\"qwer');
      });
    });

    describe('Quoted strings', () => {
      it('quotes string with spaces', () => {
        check('asdf qwer', [], '"asdf qwer"');
      });
      it('quotes empty string', () => {
        check('', [], '""');
      });
      it('quotes string with tabs', () => {
        check('asdf\tqwer', [], '"asdf\tqwer"');
      });
      it('escapes only the last backslash', () => {
        check('\\asdf \\qwer\\', [], '"\\asdf \\qwer\\\\"');
      });
      it('doesn\'t escape multiple backslashes', () => {
        check('asdf \\\\qwer', [], '"asdf \\\\qwer"');
      });
      it('escapes backslashes before quotes', () => {
        check('asdf \\"qwer', [], '"asdf \\\\\\"qwer"');
      });
      it('escapes multiple backslashes at the end', () => {
        check('asdf qwer\\\\', [], '"asdf qwer\\\\\\\\"');
      });
    });

    describe('Multiple arguments', () => {
      it('joins arguments with spaces', () => {
        check('asdf', ['qwer zxcv', '', '"'], 'asdf "qwer zxcv" "" \\"');
      });
      it('array argument all in quotes', () => {
        check('asdf', ['"surounded by quotes"'], 'asdf \\"surounded by quotes\\"');
      });
      it('array argument quotes in the middle', () => {
        check('asdf', ['quotes "in the" middle'], 'asdf "quotes \\"in the\\" middle"');
      });
      it('array argument quotes near start', () => {
        check('asdf', ['"quotes" near start'], 'asdf "\\"quotes\\" near start"');
      });
      it('array argument quotes near end', () => {
        check('asdf', ['quotes "near end"'], 'asdf "quotes \\"near end\\""');
      });
    });

    describe('Args as CommandLine', () => {
      it('should handle empty string', () => {
        check('file', '', 'file');
      });
      it('should not change args', () => {
        check('file', 'foo bar baz', 'file foo bar baz');
        check('file', 'foo \\ba"r \baz', 'file foo \\ba"r \baz');
      });
    });

    describe('Real-world cases', () => {
      it('quotes within quotes', () => {
        check('cmd.exe', ['/c', 'powershell -noexit -command \'Set-location \"C:\\user\"\''], 'cmd.exe /c "powershell -noexit -command \'Set-location \\\"C:\\user\\"\'"');
      });
      it('space within quotes', () => {
        check('cmd.exe', ['/k', '"C:\\Users\\alros\\Desktop\\test script.bat"'], 'cmd.exe /k \\"C:\\Users\\alros\\Desktop\\test script.bat\\"');
      });
    });
  });

  describe('WindowsPtyAgent', () => {
    it('closes a connected system console through its native session handle once', (t) => {
      // This fixture owns no console or process. Stub both legacy operations
      // so a regression cannot enumerate or signal any host process.
      const lookup = t.mock.fn(async () => []);
      const signalProcess = t.mock.method(process, 'kill', () => true);
      const nativeKill = t.mock.fn();
      const term: any = Object.create(WindowsPtyAgent.prototype);
      term._isClosed = false;
      term._useConptyDll = false;
      term._innerPid = 123;
      term._inSocket = { readable: true, destroy: t.mock.fn() };
      term._outSocket = { readable: true, resume: t.mock.fn() };
      term._pty = 1;
      term._ptyNative = { kill: nativeKill };
      term._getConsoleProcessList = lookup;

      term.kill();
      term.kill();

      assert.deepStrictEqual(nativeKill.mock.calls.map(call => call.arguments), [[1, false]]);
      assert.strictEqual(lookup.mock.callCount(), 0);
      assert.strictEqual(signalProcess.mock.callCount(), 0);
    });

    [false, true].forEach(useConptyDll => {
      describe(`closed sessions (useConptyDll = ${useConptyDll})`, () => {
        function createAgent(connection?: TestConoutConnection, commandLine: string = ''): WindowsPtyAgent {
          return new WindowsPtyAgent(
            'cmd.exe', commandLine, Object.keys(process.env).map(k => `${k}=${process.env[k]}`),
            process.cwd(), 80, 30, false, useConptyDll, false,
            connection ? createTestAgentOptions(connection, 1000) : undefined
          );
        }

        it('blocks operations immediately after kill while the exit notification is pending', (t) => {
          const connection = new TestConoutConnection();
          const term = createAgent(connection);
          const native: IConptyNative = loadNativeModule('conpty').module;
          // Observe the JS boundary without passing a closed handle to native code
          // when this regression is run against an older implementation.
          const resize = t.mock.method(native, 'resize', () => {});
          const clear = t.mock.method(native, 'clear', () => {});
          const reparent = t.mock.method(native, 'reparent', () => false);
          try {
            term.kill();
            assert.strictEqual(term.exitCode, undefined, 'closing must not invent a process exit notification');
            assert.throws(() => term.resize(90, 40), /Cannot resize a pty that has already exited/);
            term.clear();
            assert.strictEqual(term.setParentWindow(Buffer.alloc(process.arch === 'ia32' ? 4 : 8)), false);
            assert.strictEqual(resize.mock.callCount(), 0);
            assert.strictEqual(clear.mock.callCount(), 0);
            assert.strictEqual(reparent.mock.callCount(), 0);
          } finally {
            term.inSocket.destroy();
            term.outSocket.destroy();
          }
        });

        it('retires an unconnected session once and ignores late worker callbacks', (t) => {
          const connection = new TestConoutConnection();
          const term = createAgent(connection);
          const native: IConptyNative = loadNativeModule('conpty').module;
          const kill = t.mock.method(native, 'kill');
          const connect = t.mock.method(native, 'connect');
          let errors = 0;
          term.onError(() => errors++);
          try {
            term.kill();
            term.kill();
            connection.fireReady();
            connection.fireError(new Error('late worker error'));
            assert.strictEqual(kill.mock.callCount(), 1);
            assert.strictEqual(connect.mock.callCount(), 0);
            assert.strictEqual(connection.connectSocketCallCount, 0);
            assert.strictEqual(connection.isDisposed, true);
            assert.strictEqual(term.inSocket.destroyed, true);
            assert.strictEqual(term.outSocket.destroyed, true);
            assert.strictEqual(term.innerPid, 0);
            assert.strictEqual(errors, 0);
            assert.throws(() => native.connect(term.pty, 'cmd.exe', process.cwd(), [], useConptyDll, () => {}), /Invalid pty handle/);
          } finally {
            term.inSocket.destroy();
            term.outSocket.destroy();
          }
        });

        it('ignores repeated native operations on a session closed before connection', () => {
          const native: IConptyNative = loadNativeModule('conpty').module;
          const term = native.startProcess('cmd.exe', 80, 30, false, `closed-${process.pid}-${Math.random()}`, false, useConptyDll);
          native.kill(term.pty, useConptyDll);
          assert.doesNotThrow(() => native.kill(term.pty, useConptyDll));
          assert.doesNotThrow(() => native.resize(term.pty, 90, 40, useConptyDll));
          assert.doesNotThrow(() => native.clear(term.pty, useConptyDll));
          assert.strictEqual(native.reparent(term.pty, Buffer.alloc(process.arch === 'ia32' ? 4 : 8), useConptyDll), false);
          assert.throws(() => native.connect(term.pty, 'cmd.exe', process.cwd(), [], useConptyDll, () => {}), /Invalid pty handle/);
        });

        it('preserves the process exit callback after closing a connected session once', async (t) => {
          const term = createAgent();
          // WindowsTerminal consumes this stream. A direct agent fixture must
          // drain it too: unread output can hold EOF and the close event even
          // after the native process exit callback has arrived.
          term.outSocket.resume();
          const native: IConptyNative = loadNativeModule('conpty').module;
          const nativeKill = native.kill.bind(native);
          const kill = t.mock.method(native, 'kill');
          const closed = new Promise<void>((resolve, reject) => {
            term.outSocket.once('close', resolve);
            term.onError(reject);
          });
          try {
            await pollUntil(() => term.innerPid > 0, 10000, 10);
            term.kill();
            term.kill();
            assert.strictEqual(term.exitCode, undefined, 'the native callback must still supply the exit code');
            assert.throws(() => term.resize(90, 40), /Cannot resize a pty that has already exited/);
            term.clear();
            await pollUntil(() => kill.mock.callCount() === 1, 10000, 10);
            assert.strictEqual(kill.mock.callCount(), 1);
            // Exercise the native guards as well as the agent's closed state.
            nativeKill(term.pty, useConptyDll);
            native.resize(term.pty, 90, 40, useConptyDll);
            native.clear(term.pty, useConptyDll);
            assert.strictEqual(native.reparent(term.pty, Buffer.alloc(process.arch === 'ia32' ? 4 : 8), useConptyDll), false);
            await closed;
            await pollUntil(() => term.exitCode !== undefined, 10000, 10);
            assert.strictEqual(typeof term.exitCode, 'number');
          } finally {
            term.kill();
            term.inSocket.destroy();
            term.outSocket.destroy();
          }
        });

        it('keeps final output and the real exit code when the process finishes naturally', async (t) => {
          const term = createAgent(undefined, '/d /c echo lifecycle-final-marker & exit /b 37');
          const native: IConptyNative = loadNativeModule('conpty').module;
          const kill = t.mock.method(native, 'kill');
          let output = '';
          term.outSocket.on('data', data => output += data);
          try {
            await new Promise<void>((resolve, reject) => {
              term.onExit(() => resolve());
              term.onError(reject);
            });
            assert.ok(output.includes('lifecycle-final-marker'), output);
            assert.strictEqual(term.exitCode, 37);
            assert.deepStrictEqual(kill.mock.calls.map(call => call.arguments), [[term.pty, useConptyDll]]);
            term.kill();
            term.kill();
            term.clear();
            assert.strictEqual(kill.mock.callCount(), 1);
            assert.throws(() => term.resize(90, 40), /Cannot resize a pty that has already exited/);
          } finally {
            term.kill();
            term.inSocket.destroy();
            term.outSocket.destroy();
          }
        });
      });
    });

    describe('connection timing (issue #763)', () => {
      it('should fail without connecting when the worker times out', async () => {
        const connection = new TestConoutConnection();
        const term = new WindowsPtyAgent(
          'cmd.exe',
          '/c echo test',
          Object.keys(process.env).map(k => `${k}=${process.env[k]}`),
          process.cwd(),
          80,
          30,
          false,
          false,
          false,
          createTestAgentOptions(connection, 10)
        );

        let eventLoopResponsive = false;
        setImmediate(() => eventLoopResponsive = true);
        const error = await new Promise<Error>(resolve => term.onError(resolve));

        assert.strictEqual(error.message, 'Timed out waiting for ConPTY output worker');
        assert.strictEqual(eventLoopResponsive, true, 'event loop should remain responsive');
        assert.strictEqual(connection.connectSocketCallCount, 0);
        assert.strictEqual(connection.isDisposed, true);
        assert.strictEqual(term.innerPid, 0);

        connection.fireReady();
        assert.strictEqual(connection.connectSocketCallCount, 0, 'late readiness must be ignored');
      });

      it('should fail when the worker errors before becoming ready', async () => {
        const connection = new TestConoutConnection();
        const term = new WindowsPtyAgent(
          'cmd.exe',
          '/c echo test',
          Object.keys(process.env).map(k => `${k}=${process.env[k]}`),
          process.cwd(),
          80,
          30,
          false,
          false,
          false,
          createTestAgentOptions(connection, 1000)
        );

        const expectedError = new Error('worker failed');
        const errorPromise = new Promise<Error>(resolve => term.onError(resolve));
        connection.fireError(expectedError);
        const error = await errorPromise;

        assert.strictEqual(error, expectedError);
        assert.strictEqual(connection.connectSocketCallCount, 0);
        assert.strictEqual(connection.isDisposed, true);
        assert.strictEqual(term.innerPid, 0);
      });

      it('should ignore worker events after kill before readiness', () => {
        const connection = new TestConoutConnection();
        const term = new WindowsPtyAgent(
          'cmd.exe',
          '/c echo test',
          Object.keys(process.env).map(k => `${k}=${process.env[k]}`),
          process.cwd(),
          80,
          30,
          false,
          false,
          false,
          createTestAgentOptions(connection, 1000)
        );
        let errorCount = 0;
        term.onError(() => errorCount++);

        term.kill();
        connection.fireReady();
        connection.fireError(new Error('late error'));

        assert.strictEqual(connection.connectSocketCallCount, 0);
        assert.strictEqual(errorCount, 0);
      });

      it('should defer conptyNative.connect() until worker is ready', function (t, done) {

        const term = new WindowsPtyAgent(
          'cmd.exe',
          '/c echo test',
          Object.keys(process.env).map(k => `${k}=${process.env[k]}`),
          process.cwd(),
          80,
          30,
          false,
          false,
          false
        );

        // The innerPid should be 0 initially since connect() is deferred
        // until the worker signals ready. This verifies the fix for #763.
        const initialPid = term.innerPid;

        // Wait for the connection to complete via ready_datapipe event
        term.outSocket.on('ready_datapipe', () => {
          // After worker is ready and connect() is called, innerPid should be set
          // Use a small delay to ensure _completePtyConnection has run
          setTimeout(() => {
            assert.notStrictEqual(term.innerPid, 0, 'innerPid should be set after worker is ready');
            assert.strictEqual(initialPid, 0, 'innerPid should have been 0 before worker was ready');
            term.kill();
            done();
          }, 100);
        });
      });

      it('should successfully spawn a process after deferred connection', function (t, done) {

        const term = new WindowsPtyAgent(
          'cmd.exe',
          '/c echo hello',
          Object.keys(process.env).map(k => `${k}=${process.env[k]}`),
          process.cwd(),
          80,
          30,
          false,
          false,
          false
        );

        let output = '';
        term.outSocket.on('data', (data: string) => {
          output += data;
        });

        // Wait for process to complete and verify output
        setTimeout(() => {
          assert.ok(output.includes('hello'), `Expected output to contain "hello", got: ${output}`);
          term.kill();
          done();
        }, 2000);
      });

      it('should allow async work between construction and connection (non-blocking)', function (t, done) {

        // Track the sequence of events to verify non-blocking behavior
        const events: string[] = [];

        const term = new WindowsPtyAgent(
          'cmd.exe',
          '/c echo test',
          Object.keys(process.env).map(k => `${k}=${process.env[k]}`),
          process.cwd(),
          80,
          30,
          false,
          false,
          false
        );

        events.push('constructor_returned');
        assert.strictEqual(term.innerPid, 0, 'innerPid should be 0 immediately after construction');

        // Schedule async work - this MUST run before ready_datapipe if constructor is non-blocking
        setImmediate(() => {
          events.push('setImmediate_ran');
          // innerPid might still be 0 or might be set by now, depending on timing
          // The key is that setImmediate ran, proving the event loop wasn't blocked
        });

        term.outSocket.on('ready_datapipe', () => {
          events.push('ready_datapipe');

          setTimeout(() => {
            events.push('final_check');

            // Verify the sequence: constructor returned, then async work could run
            assert.ok(events.includes('constructor_returned'), 'constructor should have returned');
            assert.ok(events.includes('setImmediate_ran'), 'setImmediate should have run (event loop not blocked)');
            assert.ok(events.indexOf('constructor_returned') < events.indexOf('setImmediate_ran'),
              'constructor should return before setImmediate runs');

            // Most importantly: innerPid should now be set
            assert.notStrictEqual(term.innerPid, 0, 'innerPid should be set after connection');

            term.kill();
            done();
          }, 100);
        });
      });
    });
  });
}

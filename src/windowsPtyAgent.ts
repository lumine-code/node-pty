/**
 * Copyright (c) 2012-2015, Christopher Jeffrey, Peter Sunde (MIT License)
 * Copyright (c) 2016, Daniel Imms (MIT License).
 * Copyright (c) 2018, Microsoft Corporation (MIT License).
 */

import * as fs from 'fs';
import * as path from 'path';
import { Socket } from 'net';
import { ArgvOrCommandLine } from './types';
import { ConoutConnection, IConoutConnection } from './windowsConoutConnection';
import { EventEmitter2, IEvent } from './eventEmitter2';
import { loadNativeModule } from './utils';

let conptyNative: IConptyNative;

/**
 * The amount of time to wait for additional data after the conpty shell process has exited before
 * shutting down the socket. The timer will be reset if a new data event comes in after the timer
 * has started.
 */
const FLUSH_DATA_INTERVAL = 1000;
const CONNECTION_TIMEOUT = 5000;

export interface IWindowsPtyAgentOptions {
  readonly connectionTimeout: number;
  readonly conoutConnectionFactory: (conoutPipeName: string, useConptyDll: boolean) => IConoutConnection;
}

const defaultWindowsPtyAgentOptions: IWindowsPtyAgentOptions = {
  connectionTimeout: CONNECTION_TIMEOUT,
  conoutConnectionFactory: conoutPipeName => new ConoutConnection(conoutPipeName)
};

/**
 * This agent sits between the WindowsTerminal class and provides an interface for conpty.
 */
export class WindowsPtyAgent {
  private _inSocket: Socket;
  private _outSocket: Socket;
  private _innerPid: number = 0;
  private _closeTimeout: NodeJS.Timeout | undefined;
  private _connectionTimeout: NodeJS.Timeout | undefined;
  private _exitCode: number | undefined;
  private _isClosed: boolean = false;
  private _nativeClosed = false;
  private _outSocketClosed = false;
  private _exitEmitted = false;
  private _conoutSocketWorker: IConoutConnection;

  private _onError = new EventEmitter2<Error>();
  public get onError(): IEvent<Error> { return this._onError.event; }
  private _onExit = new EventEmitter2<number>();
  public get onExit(): IEvent<number> { return this._onExit.event; }

  private _fd: any;
  private _pty: number;
  private _ptyNative: IConptyNative;

  public get inSocket(): Socket { return this._inSocket; }
  public get outSocket(): Socket { return this._outSocket; }
  public get fd(): any { return this._fd; }
  public get innerPid(): number { return this._innerPid; }
  public get pty(): number { return this._pty; }

  private _pendingPtyInfo: { commandLine: string, cwd: string, env: string[] } | undefined;

  constructor(
    file: string,
    args: ArgvOrCommandLine,
    env: string[],
    cwd: string,
    cols: number,
    rows: number,
    debug: boolean,
    private _useConptyDll: boolean = false,
    conptyInheritCursor: boolean = false,
    options: IWindowsPtyAgentOptions = defaultWindowsPtyAgentOptions
  ) {
    if (!conptyNative) {
      conptyNative = loadNativeModule('conpty').module;
    }
    this._ptyNative = conptyNative;

    // Sanitize input variable.
    cwd = path.resolve(cwd);

    // Compose command line
    const commandLine = argsToCommandLine(file, args);

    // Open pty session.
    const term = this._ptyNative.startProcess(file, cols, rows, debug, this._generatePipeName(), conptyInheritCursor, this._useConptyDll);

    // Not available on windows.
    this._fd = term.fd;

    // Generated incremental number that has no real purpose besides  using it
    // as a terminal id.
    this._pty = term.pty;

    // Create terminal pipe IPC channel and forward to a local unix socket.
    this._outSocket = new Socket();
    this._outSocket.setEncoding('utf8');
    // The conout socket must be ready out on another thread to avoid deadlocks
    // We must wait for the worker to connect before calling conptyNative.connect()
    // to avoid blocking the Node.js event loop in ConnectNamedPipe.
    // See https://github.com/microsoft/node-pty/issues/763
    let inputFd: number | undefined;
    let inputSocket: Socket | undefined;
    try {
      inputFd = fs.openSync(term.conin, 'w');
      inputSocket = new Socket({ fd: inputFd, readable: false, writable: true });
      inputSocket.setEncoding('utf8');
      this._inSocket = inputSocket;
      this._conoutSocketWorker = options.conoutConnectionFactory(term.conout, this._useConptyDll);
    } catch (error) {
      if (inputSocket) {
        inputSocket.destroy();
      } else if (inputFd !== undefined) {
        fs.closeSync(inputFd);
      }
      this._outSocket.destroy();
      this._closeNative();
      throw error;
    }

    // Store pending connection info - we'll complete the connection when worker is ready
    this._pendingPtyInfo = { commandLine, cwd, env };

    // Never call connect() before the worker is ready, as ConnectNamedPipe
    // would block the Node.js event loop while waiting for the output client.
    this._connectionTimeout = setTimeout(() => {
      this._failPtyConnection(new Error('Timed out waiting for ConPTY output worker'));
    }, options.connectionTimeout);

    const onSocketConnectError = (error: Error): void => this._failPtyConnection(error);
    this._outSocket.on('error', onSocketConnectError);
    this._outSocket.once('connect', () => {
      this._outSocket.removeListener('error', onSocketConnectError);
      this._outSocket.emit('ready_datapipe');
    });
    // The output channel owns the worker's lifetime. Retire it only after the
    // final output has drained, including natural process exits and kills that
    // produce no further data. Closing also releases the remaining input end.
    this._outSocket.once('close', () => {
      this._outSocketClosed = true;
      clearTimeout(this._closeTimeout);
      this._inSocket.destroy();
      if (!this._outSocket.readableEnded) {
        this.kill();
      }
      this._conoutSocketWorker.dispose();
      this._finishExit();
    });

    this._conoutSocketWorker.onError(error => this._failPtyConnection(error));
    this._conoutSocketWorker.onReady(() => this._completePtyConnection());
  }

  private _completePtyConnection(): void {
    if (!this._pendingPtyInfo) {
      return;
    }
    const { commandLine, cwd, env } = this._pendingPtyInfo;
    this._pendingPtyInfo = undefined;
    this._clearConnectionTimeout();
    try {
      this._conoutSocketWorker.connectSocket(this._outSocket);
      if (this._isClosed) {
        return;
      }
      // The worker has connected to the native output pipe, so this should not
      // block waiting for a client in ConnectNamedPipe.
      const connect = this._ptyNative.connect(this._pty, commandLine, cwd, env, this._useConptyDll, c => this._$onProcessExit(c));
      this._innerPid = connect.pid;
    } catch (err) {
      const code = /error code: (\d+)/.exec((err as Error).message)?.[1];
      this._failPtyConnection(err as Error, code ? parseInt(code, 10) : -1);
    }
  }

  private _failPtyConnection(error: Error, exitCode: number = -1): void {
    if (this._isClosed) {
      return;
    }
    this._clearConnectionTimeout();
    this._pendingPtyInfo = undefined;
    this._isClosed = true;
    this._exitCode = exitCode;
    this._closeNative();
    this._conoutSocketWorker.dispose();
    this._inSocket.destroy();
    this._outSocket.destroy();
    this._onError.fire(error);
  }

  private _clearConnectionTimeout(): void {
    if (this._connectionTimeout) {
      clearTimeout(this._connectionTimeout);
      this._connectionTimeout = undefined;
    }
  }

  public resize(cols: number, rows: number): void {
    if (this._isClosed) {
      throw new Error('Cannot resize a pty that has already exited');
    }
    this._ptyNative.resize(this._pty, cols, rows, this._useConptyDll);
  }

  public clear(): void {
    if (this._isClosed) {
      return;
    }
    this._ptyNative.clear(this._pty, this._useConptyDll);
  }

  /** Sends the host HWND to ConPTY before connection or after a window move. */
  public setParentWindow(handle: Buffer): boolean {
    if (this._isClosed) {
      return false;
    }
    return this._ptyNative.reparent(this._pty, handle, this._useConptyDll);
  }

  public kill(): void {
    if (this._isClosed) {
      return;
    }
    this._isClosed = true;
    // Retire the startup request before closing its pipes or native handles.
    this._clearConnectionTimeout();
    this._pendingPtyInfo = undefined;
    this._inSocket.destroy();

    if (this._innerPid === 0) {
      this._conoutSocketWorker.dispose();
      this._outSocket.destroy();
    } else {
      // Older versions of ConPTY wait for output to drain while closing.
      this._outSocket.resume();
    }
    this._closeNative();
  }

  private _closeNative(): void {
    if (this._nativeClosed) {
      return;
    }
    this._nativeClosed = true;
    this._ptyNative.kill(this._pty, this._useConptyDll);
  }

  private _finishExit(): void {
    if (this._exitEmitted || !this._outSocketClosed || (this._innerPid !== 0 && this._exitCode === undefined)) {
      return;
    }
    this._exitEmitted = true;
    this._closeNative();
    this._onExit.fire(this._exitCode ?? 0);
  }

  public get exitCode(): number | undefined {
    return this._exitCode;
  }

  private _generatePipeName(): string {
    return `conpty-${Math.random() * 10000000}`;
  }

  /**
   * Triggered from the native side when a contpy process exits.
   */
  private _$onProcessExit(exitCode: number): void {
    if (this._exitCode !== undefined) {
      return;
    }
    this._isClosed = true;
    this._exitCode = exitCode;
    if (!this._useConptyDll && !this._outSocketClosed) {
      this._flushDataAndCleanUp();
      this._outSocket.on('data', () => this._flushDataAndCleanUp());
    }
    this._finishExit();
  }

  private _flushDataAndCleanUp(): void {
    if (this._useConptyDll) {
      return;
    }
    if (this._closeTimeout) {
      clearTimeout(this._closeTimeout);
    }
    this._closeTimeout = setTimeout(() => this._cleanUpProcess(), FLUSH_DATA_INTERVAL);
  }

  private _cleanUpProcess(): void {
    if (this._useConptyDll) {
      return;
    }
    this._inSocket.readable = false;
    this._outSocket.readable = false;
    this._outSocket.destroy();
  }
}

// Convert argc/argv into a Win32 command-line following the escaping convention
// documented on MSDN (e.g. see CommandLineToArgvW documentation). Copied from
// winpty project.
export function argsToCommandLine(file: string, args: ArgvOrCommandLine): string {
  if (isCommandLine(args)) {
    if (args.length === 0) {
      return file;
    }
    return `${argsToCommandLine(file, [])} ${args}`;
  }
  const argv = [file];
  Array.prototype.push.apply(argv, args);
  let result = '';
  for (let argIndex = 0; argIndex < argv.length; argIndex++) {
    if (argIndex > 0) {
      result += ' ';
    }
    const arg = argv[argIndex];
    // if it is empty or it contains whitespace and is not already quoted
    const hasLopsidedEnclosingQuote = xOr((arg[0] !== '"'), (arg[arg.length - 1] !== '"'));
    const hasNoEnclosingQuotes = ((arg[0] !== '"') && (arg[arg.length - 1] !== '"'));
    const quote =
      arg === '' ||
      (arg.indexOf(' ') !== -1 ||
      arg.indexOf('\t') !== -1) &&
      ((arg.length > 1) &&
      (hasLopsidedEnclosingQuote || hasNoEnclosingQuotes));
    if (quote) {
      result += '\"';
    }
    let bsCount = 0;
    for (let i = 0; i < arg.length; i++) {
      const p = arg[i];
      if (p === '\\') {
        bsCount++;
      } else if (p === '"') {
        result += repeatText('\\', bsCount * 2 + 1);
        result += '"';
        bsCount = 0;
      } else {
        result += repeatText('\\', bsCount);
        bsCount = 0;
        result += p;
      }
    }
    if (quote) {
      result += repeatText('\\', bsCount * 2);
      result += '\"';
    } else {
      result += repeatText('\\', bsCount);
    }
  }
  return result;
}

function isCommandLine(args: ArgvOrCommandLine): args is string {
  return typeof args === 'string';
}

function repeatText(text: string, count: number): string {
  let result = '';
  for (let i = 0; i < count; i++) {
    result += text;
  }
  return result;
}

function xOr(arg1: boolean, arg2: boolean): boolean {
  return ((arg1 && !arg2) || (!arg1 && arg2));
}

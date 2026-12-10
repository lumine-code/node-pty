/**
 * Copyright (c) 2013-2015, Christopher Jeffrey, Peter Sunde (MIT License)
 * Copyright (c) 2016, Daniel Imms (MIT License).
 * Copyright (c) 2018, Microsoft Corporation (MIT License).
 *
 * pty.cc:
 *   This file is responsible for starting processes
 *   with pseudo-terminal file descriptors.
 */

#define _WIN32_WINNT 0x600

#define NODE_ADDON_API_DISABLE_DEPRECATED
#include <node_api.h>
#include <assert.h>
#include <Shlwapi.h> // PathCombine, PathIsRelative
#include <atomic>
#include <cstring>
#include <mutex>
#include <sstream>
#include <iostream>
#include <string>
#include <thread>
#include <utility>
#include <vector>
#include <Windows.h>
#include <strsafe.h>
#include "path_util.h"
#include "conpty.h"

// Taken from the RS5 Windows SDK, but redefined here in case we're targeting <= 17134
#ifndef PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE
#define PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE \
  ProcThreadAttributeValue(22, FALSE, TRUE, FALSE)

typedef VOID* HPCON;
typedef HRESULT (__stdcall *PFNCREATEPSEUDOCONSOLE)(COORD c, HANDLE hIn, HANDLE hOut, DWORD dwFlags, HPCON* phpcon);
typedef HRESULT (__stdcall *PFNRESIZEPSEUDOCONSOLE)(HPCON hpc, COORD newSize);
typedef decltype(&ConptyClearPseudoConsole) PFNCLEARPSEUDOCONSOLE;
typedef void (__stdcall *PFNCLOSEPSEUDOCONSOLE)(HPCON hpc);
typedef decltype(&ConptyReleasePseudoConsole) PFNRELEASEPSEUDOCONSOLE;

#endif

typedef decltype(&ConptyReparentPseudoConsole) PFNREPARENTPSEUDOCONSOLE;

struct pty_baton {
  int id;
  HANDLE hIn = nullptr;
  HANDLE hOut = nullptr;
  HPCON hpc = nullptr;
  HANDLE hShell = nullptr;
  PFNCLOSEPSEUDOCONSOLE closeConsole = nullptr;

  explicit pty_baton(int id) : id(id) {}

  void closePipes() {
    for (HANDLE* pipe : { &hIn, &hOut }) {
      if (*pipe != nullptr && *pipe != INVALID_HANDLE_VALUE) {
        CloseHandle(*pipe);
      }
      *pipe = nullptr;
    }
  }
};

// On older Windows versions closing ConPTY waits for the output to drain.
// The main event loop must remain available to consume the worker's output.
class CloseConptyWorker : public Napi::AsyncWorker {
public:
  CloseConptyWorker(Napi::Env env, pty_baton& baton)
    : Napi::AsyncWorker(env, "CloseConpty"), _close(baton.closeConsole), _hpc(std::exchange(baton.hpc, nullptr)) {
    // Let a shell still initializing finish terminating before closing its
    // console. Closing first can display an initialization failure dialog.
    if (baton.hShell && TerminateProcess(baton.hShell, 1)) {
      DuplicateHandle(GetCurrentProcess(), baton.hShell, GetCurrentProcess(), &_shell, SYNCHRONIZE, FALSE, 0);
    }
  }

  ~CloseConptyWorker() override { Execute(); }

  void Execute() override {
    if (_shell != nullptr) {
      WaitForSingleObject(_shell, INFINITE);
      CloseHandle(std::exchange(_shell, nullptr));
    }
    if (_hpc != nullptr) {
      _close(std::exchange(_hpc, nullptr));
    }
  }

private:
  PFNCLOSEPSEUDOCONSOLE _close;
  HPCON _hpc;
  HANDLE _shell = nullptr;
};

static std::vector<std::unique_ptr<pty_baton>> ptyHandles;
static std::mutex g_ptyHandlesMutex;
static std::atomic<int> ptyCounter{0};

// The leading scoped-lock parameter encodes the precondition that the caller
// holds g_ptyHandlesMutex.
static pty_baton* get_pty_baton(const std::lock_guard<std::mutex>&, int id) {
  auto it = std::find_if(ptyHandles.begin(), ptyHandles.end(), [id](const auto& ptyHandle) {
    return ptyHandle->id == id;
  });
  if (it != ptyHandles.end()) {
    return it->get();
  }
  return nullptr;
}

struct ExitEvent {
  DWORD exit_code = 0;
};

static void CallExitCallback(Napi::Env env, Napi::Function cb, void*, ExitEvent* exitEvent) {
  std::unique_ptr<ExitEvent> event(exitEvent);
  if (env != nullptr && !cb.IsEmpty()) {
    cb.Call({Napi::Number::New(env, static_cast<int32_t>(event->exit_code))});
  }
}

void SetupExitCallback(Napi::Env env, Napi::Function cb, pty_baton* baton) {
  auto thread = std::make_unique<std::thread>();
  auto* th = thread.get();
  // Don't use Napi::AsyncWorker which is limited by UV_THREADPOOL_SIZE.
  auto tsfn = Napi::TypedThreadSafeFunction<void, ExitEvent, CallExitCallback>::New(
      env,
      cb,                           // JavaScript function called asynchronously
      "SetupExitCallback_resource", // Name
      0,                            // Unlimited queue
      1,                            // Only one thread will use this initially
      nullptr,
      [th](Napi::Env, void*, void*) { // Finalizer used to clean threads up
        if (th->joinable()) {
          th->join();
        }
        delete th;
      });
  thread.release();
  auto waitForExit = [tsfn, baton] {
    ExitEvent *exit_event = new ExitEvent;
    // Wait for process to complete.
    WaitForSingleObject(baton->hShell, INFINITE);
    {
      std::lock_guard<std::mutex> lock(g_ptyHandlesMutex);
      GetExitCodeProcess(baton->hShell, &exit_event->exit_code);
      CloseHandle(baton->hShell);
      baton->hShell = nullptr;
      // The console can still have output after this callback. The agent
      // closes it once its output socket has closed.
      if (baton->hpc == nullptr) {
        std::erase_if(ptyHandles, [baton](const auto& ptyHandle) {
          return ptyHandle.get() == baton;
        });
      }
    }

    const auto status = tsfn.BlockingCall(exit_event);
    if (status != napi_ok) {
      // The call never reached JS, so `callback` did not run and nothing took
      // ownership of the event.
      delete exit_event;
    }

    // napi_closing already releases this thread's acquisition.
    if (status != napi_closing) {
      tsfn.Release();
    }
  };
  try {
    *th = std::thread(std::move(waitForExit));
  } catch (const std::system_error& error) {
    tsfn.Release();
    throw Napi::Error::New(env, error.what());
  }
}

Napi::Error errorWithCode(const Napi::CallbackInfo& info, const char* text) {
  std::stringstream errorText;
  errorText << text;
  errorText << ", error code: " << GetLastError();
  return Napi::Error::New(info.Env(), errorText.str());
}

// Returns a new server named pipe.  It has not yet been connected.
bool createDataServerPipe(bool write,
                          std::wstring kind,
                          HANDLE* hServer,
                          std::wstring &name,
                          const std::wstring &pipeName)
{
  *hServer = INVALID_HANDLE_VALUE;

  name = L"\\\\.\\pipe\\" + pipeName + L"-" + kind;

  const DWORD winOpenMode =  PIPE_ACCESS_INBOUND | PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE/*  | FILE_FLAG_OVERLAPPED */;

  SECURITY_ATTRIBUTES sa = {};
  sa.nLength = sizeof(sa);

  *hServer = CreateNamedPipeW(
      name.c_str(),
      /*dwOpenMode=*/winOpenMode,
      /*dwPipeMode=*/PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
      /*nMaxInstances=*/1,
      /*nOutBufferSize=*/128 * 1024,
      /*nInBufferSize=*/128 * 1024,
      /*nDefaultTimeOut=*/30000,
      &sa);

  return *hServer != INVALID_HANDLE_VALUE;
}

HANDLE LoadConptyDll(const Napi::CallbackInfo& info,
                     const bool useConptyDll)
{
  if (!useConptyDll) {
    static HMODULE systemConpty = GetModuleHandleW(L"kernel32.dll");
    return systemConpty;
  }

  // Keep the DLL loaded for the native handles and asynchronous close work.
  static HMODULE bundledConpty = [&info] {
    wchar_t currentDir[MAX_PATH];
    HMODULE hModule = GetModuleHandleA("conpty.node");
    if (hModule == NULL) {
      throw errorWithCode(info, "Failed to get conpty.node module handle");
    }
    DWORD result = GetModuleFileNameW(hModule, currentDir, MAX_PATH);
    if (result == 0) {
      throw errorWithCode(info, "Failed to get conpty.node module file name");
    }
    PathRemoveFileSpecW(currentDir);
    wchar_t conptyDllPath[MAX_PATH];
    PathCombineW(conptyDllPath, currentDir, L"conpty\\conpty.dll");
    if (!path_util::file_exists(conptyDllPath)) {
      std::wstring errorMessage = L"Cannot find conpty.dll at " + std::wstring(conptyDllPath);
      std::string errorMessageStr = path_util::wstring_to_string(errorMessage);
      throw errorWithCode(info, errorMessageStr.c_str());
    }
    HMODULE library = LoadLibraryW(conptyDllPath);
    if (library == nullptr) {
      throw errorWithCode(info, "Failed to load conpty.dll");
    }
    return library;
  }();
  return bundledConpty;
}

HRESULT CreateNamedPipesAndPseudoConsole(const Napi::CallbackInfo& info,
                                         COORD size,
                                         DWORD dwFlags,
                                         pty_baton& baton,
                                         std::wstring& inName,
                                         std::wstring& outName,
                                         const std::wstring& pipeName,
                                         const bool useConptyDll)
{
  HANDLE hLibrary = LoadConptyDll(info, useConptyDll);
  bool fLoadedDll = hLibrary != nullptr;
  if (fLoadedDll)
  {
    PFNCREATEPSEUDOCONSOLE const pfnCreate = (PFNCREATEPSEUDOCONSOLE)GetProcAddress(
        (HMODULE)hLibrary,
        useConptyDll ? "ConptyCreatePseudoConsole" : "CreatePseudoConsole");
    if (pfnCreate)
    {
      baton.closeConsole = (PFNCLOSEPSEUDOCONSOLE)GetProcAddress(
          (HMODULE)hLibrary, useConptyDll ? "ConptyClosePseudoConsole" : "ClosePseudoConsole");
      if (!baton.closeConsole) {
        return HRESULT_FROM_WIN32(GetLastError());
      }
      bool success = createDataServerPipe(true, L"in", &baton.hIn, inName, pipeName);
      if (!success)
      {
        return HRESULT_FROM_WIN32(GetLastError());
      }
      success = createDataServerPipe(false, L"out", &baton.hOut, outName, pipeName);
      if (!success)
      {
        return HRESULT_FROM_WIN32(GetLastError());
      }
      return pfnCreate(size, baton.hIn, baton.hOut, dwFlags, &baton.hpc);
    }
    else
    {
      // Failed to find CreatePseudoConsole in kernel32. This is likely because
      //    the user is not running a build of Windows that supports that API.
      return HRESULT_FROM_WIN32(GetLastError());
    }
  } else {
    throw errorWithCode(info, "Failed to load conpty.dll");
  }

  // Failed to find  kernel32. This is realy unlikely - honestly no idea how
  //    this is even possible to hit.
  return HRESULT_FROM_WIN32(GetLastError());
}

static Napi::Value PtyStartProcess(const Napi::CallbackInfo& info) {
  Napi::Env env(info.Env());
  Napi::HandleScope scope(env);

  Napi::Object marshal;
  std::wstring inName, outName;
  BOOL fSuccess = FALSE;
  std::unique_ptr<wchar_t[]> mutableCommandline;
  PROCESS_INFORMATION _piClient{};

  if (info.Length() != 7 ||
      !info[0].IsString() ||
      !info[1].IsNumber() ||
      !info[2].IsNumber() ||
      !info[3].IsBoolean() ||
      !info[4].IsString() ||
      !info[5].IsBoolean() ||
      !info[6].IsBoolean()) {
    throw Napi::Error::New(env, "Usage: pty.startProcess(file, cols, rows, debug, pipeName, inheritCursor, useConptyDll)");
  }

  const std::wstring filename(path_util::to_wstring(info[0].As<Napi::String>()));
  const SHORT cols = static_cast<SHORT>(info[1].As<Napi::Number>().Uint32Value());
  const SHORT rows = static_cast<SHORT>(info[2].As<Napi::Number>().Uint32Value());
  const bool debug = info[3].As<Napi::Boolean>().Value();
  const std::wstring pipeName(path_util::to_wstring(info[4].As<Napi::String>()));
  const bool inheritCursor = info[5].As<Napi::Boolean>().Value();
  const bool useConptyDll = info[6].As<Napi::Boolean>().Value();

  // use environment 'Path' variable to determine location of
  // the relative path that we have recieved (e.g cmd.exe)
  std::wstring shellpath;
  if (::PathIsRelativeW(filename.c_str())) {
    shellpath = path_util::get_shell_path(filename.c_str());
  } else {
    shellpath = filename;
  }

  if (shellpath.empty() || !path_util::file_exists(shellpath)) {
    std::string why;
    why += "File not found: ";
    why += path_util::wstring_to_string(shellpath);
    throw Napi::Error::New(env, why);
  }

  auto baton = std::make_unique<pty_baton>(++ptyCounter);
  try {
    HRESULT hr = CreateNamedPipesAndPseudoConsole(info, {cols, rows}, inheritCursor ? PSEUDOCONSOLE_INHERIT_CURSOR : 0, *baton, inName, outName, pipeName, useConptyDll);

    // Restore default handling of ctrl+c
    SetConsoleCtrlHandler(NULL, FALSE);

    if (FAILED(hr)) {
      throw Napi::Error::New(env, "Cannot launch conpty");
    }

    marshal = Napi::Object::New(env);
    marshal.Set("fd", Napi::Number::New(env, -1));
    marshal.Set("pty", Napi::Number::New(env, baton->id));
    marshal.Set("conin", Napi::String::New(env, path_util::wstring_to_string(inName)));
    marshal.Set("conout", Napi::String::New(env, path_util::wstring_to_string(outName)));
    std::lock_guard<std::mutex> lock(g_ptyHandlesMutex);
    ptyHandles.emplace_back(std::move(baton));
  } catch (...) {
    baton->closePipes();
    if (baton->hpc != nullptr) {
      baton->closeConsole(baton->hpc);
    }
    throw;
  }
  return marshal;
}

static Napi::Value PtyConnect(const Napi::CallbackInfo& info) {
  Napi::Env env(info.Env());
  Napi::HandleScope scope(env);

  // If we're working with conpty's we need to call ConnectNamedPipe here AFTER
  //    the Socket has attempted to connect to the other end, then actually
  //    spawn the process here.

  std::stringstream errorText;
  BOOL fSuccess = FALSE;

  if (info.Length() != 6 ||
      !info[0].IsNumber() ||
      !info[1].IsString() ||
      !info[2].IsString() ||
      !info[3].IsArray() ||
      !info[4].IsBoolean() ||
      !info[5].IsFunction()) {
    throw Napi::Error::New(env, "Usage: pty.connect(id, cmdline, cwd, env, useConptyDll, exitCallback)");
  }

  const int id = info[0].As<Napi::Number>().Int32Value();
  const std::wstring cmdline(path_util::to_wstring(info[1].As<Napi::String>()));
  const std::wstring cwd(path_util::to_wstring(info[2].As<Napi::String>()));
  const Napi::Array envValues = info[3].As<Napi::Array>();
  const bool useConptyDll = info[4].As<Napi::Boolean>().Value();
  Napi::Function exitCallback = info[5].As<Napi::Function>();

  // Prepare command line
  std::unique_ptr<wchar_t[]> mutableCommandline = std::make_unique<wchar_t[]>(cmdline.length() + 1);
  HRESULT hr = StringCchCopyW(mutableCommandline.get(), cmdline.length() + 1, cmdline.c_str());

  // Prepare cwd
  std::unique_ptr<wchar_t[]> mutableCwd = std::make_unique<wchar_t[]>(cwd.length() + 1);
  hr = StringCchCopyW(mutableCwd.get(), cwd.length() + 1, cwd.c_str());

  // Prepare environment
  std::wstring envStr;
  if (!envValues.IsEmpty()) {
    std::wstring envBlock;
    for(uint32_t i = 0; i < envValues.Length(); i++) {
      envBlock += path_util::to_wstring(envValues.Get(i).As<Napi::String>());
      envBlock += L'\0';
    }
    envBlock += L'\0';
    envStr = std::move(envBlock);
  }
  std::vector<wchar_t> envV(envStr.cbegin(), envStr.cend());
  LPWSTR envArg = envV.empty() ? nullptr : envV.data();

  // Keep the registry lease through process creation and exit-callback setup.
  // A closed or already connected session must never reuse its native handles.
  std::lock_guard<std::mutex> lock(g_ptyHandlesMutex);
  pty_baton* handle = get_pty_baton(lock, id);
  if (!handle || handle->hpc == nullptr || handle->hShell != nullptr ||
      handle->hIn == nullptr || handle->hOut == nullptr) {
    throw Napi::Error::New(env, "Invalid pty handle");
  }

  for (HANDLE pipe : {handle->hIn, handle->hOut}) {
    if (!ConnectNamedPipe(pipe, nullptr) && GetLastError() != ERROR_PIPE_CONNECTED) {
      throw errorWithCode(info, "ConnectNamedPipe failed");
    }
  }

  PFNRELEASEPSEUDOCONSOLE releaseConsole = nullptr;
  if (useConptyDll) {
    releaseConsole = (PFNRELEASEPSEUDOCONSOLE)GetProcAddress(
        (HMODULE)LoadConptyDll(info, true), "ConptyReleasePseudoConsole");
  }

  // Attach the pseudoconsole to the client application we're creating
  STARTUPINFOEXW siEx{0};
  siEx.StartupInfo.cb = sizeof(STARTUPINFOEXW);
  siEx.StartupInfo.dwFlags |= STARTF_USESTDHANDLES;
  siEx.StartupInfo.hStdError = nullptr;
  siEx.StartupInfo.hStdInput = nullptr;
  siEx.StartupInfo.hStdOutput = nullptr;

  SIZE_T size = 0;
  InitializeProcThreadAttributeList(NULL, 1, 0, &size);
  std::unique_ptr<BYTE[]> attrList = std::make_unique<BYTE[]>(size);
  siEx.lpAttributeList = reinterpret_cast<PPROC_THREAD_ATTRIBUTE_LIST>(attrList.get());

  fSuccess = InitializeProcThreadAttributeList(siEx.lpAttributeList, 1, 0, &size);
  if (!fSuccess) {
    Napi::Error error = errorWithCode(info, "InitializeProcThreadAttributeList failed");
    throw error;
  }
  fSuccess = UpdateProcThreadAttribute(siEx.lpAttributeList,
                                       0,
                                       PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                                       handle->hpc,
                                       sizeof(HPCON),
                                       NULL,
                                       NULL);
  if (!fSuccess) {
    Napi::Error error = errorWithCode(info, "UpdateProcThreadAttribute failed");
    DeleteProcThreadAttributeList(siEx.lpAttributeList);
    throw error;
  }

  PROCESS_INFORMATION piClient{};
  fSuccess = !!CreateProcessW(
      nullptr,
      mutableCommandline.get(),
      nullptr,                      // lpProcessAttributes
      nullptr,                      // lpThreadAttributes
      false,                        // bInheritHandles VERY IMPORTANT that this is false
      EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT, // dwCreationFlags
      envArg,                       // lpEnvironment
      mutableCwd.get(),             // lpCurrentDirectory
      &siEx.StartupInfo,            // lpStartupInfo
      &piClient                     // lpProcessInformation
  );
  if (!fSuccess) {
    Napi::Error error = errorWithCode(info, "Cannot create process");
    DeleteProcThreadAttributeList(siEx.lpAttributeList);
    throw error;
  }

  DeleteProcThreadAttributeList(siEx.lpAttributeList);

  if (releaseConsole) {
    releaseConsole(handle->hpc);
  }

  // Update handle
  handle->hShell = piClient.hProcess;

  // Close the thread handle to avoid resource leak
  CloseHandle(piClient.hThread);
  // Close the input read and output write handle of the pseudoconsole
  handle->closePipes();

  try {
    SetupExitCallback(env, exitCallback, handle);
  } catch (...) {
    TerminateProcess(handle->hShell, 1);
    CloseHandle(handle->hShell);
    handle->hShell = nullptr;
    throw;
  }

  // Return
  auto marshal = Napi::Object::New(env);
  marshal.Set("pid", Napi::Number::New(env, piClient.dwProcessId));
  return marshal;
}

static Napi::Value PtyResize(const Napi::CallbackInfo& info) {
  Napi::Env env(info.Env());
  Napi::HandleScope scope(env);

  if (info.Length() != 4 ||
      !info[0].IsNumber() ||
      !info[1].IsNumber() ||
      !info[2].IsNumber() ||
      !info[3].IsBoolean()) {
    throw Napi::Error::New(env, "Usage: pty.resize(id, cols, rows, useConptyDll)");
  }

  int id = info[0].As<Napi::Number>().Int32Value();
  SHORT cols = static_cast<SHORT>(info[1].As<Napi::Number>().Uint32Value());
  SHORT rows = static_cast<SHORT>(info[2].As<Napi::Number>().Uint32Value());
  const bool useConptyDll = info[3].As<Napi::Boolean>().Value();

  std::lock_guard<std::mutex> lock(g_ptyHandlesMutex);
  const pty_baton* handle = get_pty_baton(lock, id);

  if (handle != nullptr && handle->hpc != nullptr) {
    HANDLE hLibrary = LoadConptyDll(info, useConptyDll);
    bool fLoadedDll = hLibrary != nullptr;
    if (fLoadedDll)
    {
      PFNRESIZEPSEUDOCONSOLE const pfnResizePseudoConsole = (PFNRESIZEPSEUDOCONSOLE)GetProcAddress(
        (HMODULE)hLibrary,
        useConptyDll ? "ConptyResizePseudoConsole" : "ResizePseudoConsole");
      if (pfnResizePseudoConsole)
      {
        COORD size = {cols, rows};
        pfnResizePseudoConsole(handle->hpc, size);
      }
    }
  }

  return env.Undefined();
}

static Napi::Value PtyClear(const Napi::CallbackInfo& info) {
  Napi::Env env(info.Env());
  Napi::HandleScope scope(env);

  if (info.Length() != 2 ||
      !info[0].IsNumber() ||
      !info[1].IsBoolean()) {
    throw Napi::Error::New(env, "Usage: pty.clear(id, useConptyDll)");
  }

  int id = info[0].As<Napi::Number>().Int32Value();
  const bool useConptyDll = info[1].As<Napi::Boolean>().Value();

  // This API is only supported for conpty.dll as it was introduced in a later version of Windows.
  // We could hook it up to point at >= a version of Windows only, but the future is conpty.dll
  // anyway.
  if (!useConptyDll) {
    return env.Undefined();
  }

  std::lock_guard<std::mutex> lock(g_ptyHandlesMutex);
  const pty_baton* handle = get_pty_baton(lock, id);

  if (handle != nullptr && handle->hpc != nullptr) {
    HANDLE hLibrary = LoadConptyDll(info, useConptyDll);
    bool fLoadedDll = hLibrary != nullptr;
    if (fLoadedDll)
    {
      PFNCLEARPSEUDOCONSOLE const pfnClearPseudoConsole = (PFNCLEARPSEUDOCONSOLE)GetProcAddress((HMODULE)hLibrary, "ConptyClearPseudoConsole");
      if (pfnClearPseudoConsole)
      {
        // Match frontend clear(): retain the active prompt/cursor row.
        pfnClearPseudoConsole(handle->hpc, TRUE);
      }
    }
  }

  return env.Undefined();
}

// The handle is the bytes of an HWND in native byte order, which is how Electron's
// BrowserWindow.getNativeWindowHandle() returns it.
static bool TryGetWindowHandle(const Napi::Value& value, HWND* hwnd) {
  if (!value.IsBuffer()) {
    return false;
  }
  const auto buffer = value.As<Napi::Buffer<uint8_t>>();
  if (buffer.Length() != sizeof(HWND)) {
    return false;
  }
  std::memcpy(hwnd, buffer.Data(), sizeof(*hwnd));
  return true;
}

static Napi::Value PtyReparent(const Napi::CallbackInfo& info) {
  Napi::Env env(info.Env());
  Napi::HandleScope scope(env);

  if (info.Length() != 3 ||
      !info[0].IsNumber() ||
      !info[2].IsBoolean()) {
    throw Napi::Error::New(env, "Usage: pty.reparent(id, hwnd, useConptyDll)");
  }

  int id = info[0].As<Napi::Number>().Int32Value();
  HWND newParent;
  if (!TryGetWindowHandle(info[1], &newParent)) {
    throw Napi::Error::New(env, "pty.reparent: hwnd must be a Buffer the size of an HWND");
  }
  const bool useConptyDll = info[2].As<Napi::Boolean>().Value();

  // ConptyReparentPseudoConsole only exists in the bundled conpty.dll.
  if (!useConptyDll) {
    return Napi::Boolean::New(env, false);
  }

  std::lock_guard<std::mutex> lock(g_ptyHandlesMutex);
  const pty_baton* handle = get_pty_baton(lock, id);

  bool sent = false;
  if (handle != nullptr && handle->hpc != nullptr) {
    HANDLE hLibrary = LoadConptyDll(info, useConptyDll);
    bool fLoadedDll = hLibrary != nullptr;
    if (fLoadedDll)
    {
      PFNREPARENTPSEUDOCONSOLE const pfnReparentPseudoConsole = (PFNREPARENTPSEUDOCONSOLE)GetProcAddress(
        (HMODULE)hLibrary, "ConptyReparentPseudoConsole");
      if (pfnReparentPseudoConsole)
      {
        // Asks ConPTY to make newParent the owner of the console window returned by
        // GetConsoleWindow(); ConPTY applies it asynchronously.
        sent = SUCCEEDED(pfnReparentPseudoConsole(handle->hpc, newParent));
      }
    }
  }

  return Napi::Boolean::New(env, sent);
}

static Napi::Value PtyKill(const Napi::CallbackInfo& info) {
  Napi::Env env(info.Env());
  Napi::HandleScope scope(env);

  if (info.Length() != 2 ||
      !info[0].IsNumber() ||
      !info[1].IsBoolean()) {
    throw Napi::Error::New(env, "Usage: pty.kill(id, useConptyDll)");
  }

  const int id = info[0].As<Napi::Number>().Int32Value();
  std::unique_ptr<CloseConptyWorker> closer;
  {
    std::lock_guard<std::mutex> lock(g_ptyHandlesMutex);
    pty_baton* handle = get_pty_baton(lock, id);
    if (handle == nullptr || handle->hpc == nullptr) {
      return env.Undefined();
    }

    // Take the console from the registry before queuing the close. A late
    // connection or a second kill then sees a retired session immediately.
    handle->closePipes();
    closer = std::make_unique<CloseConptyWorker>(env, *handle);
    if (handle->hShell == nullptr) {
      std::erase_if(ptyHandles, [id](const auto& ptyHandle) {
        return ptyHandle->id == id;
      });
    }
  }

  closer->Queue();
  closer.release();
  return env.Undefined();
}

/**
* Init
*/

Napi::Object init(Napi::Env env, Napi::Object exports) {
  exports.Set("startProcess", Napi::Function::New(env, PtyStartProcess));
  exports.Set("connect", Napi::Function::New(env, PtyConnect));
  exports.Set("resize", Napi::Function::New(env, PtyResize));
  exports.Set("clear", Napi::Function::New(env, PtyClear));
  exports.Set("reparent", Napi::Function::New(env, PtyReparent));
  exports.Set("kill", Napi::Function::New(env, PtyKill));
  return exports;
};

NODE_API_MODULE(NODE_GYP_MODULE_NAME, init);

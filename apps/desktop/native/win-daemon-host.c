#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <wchar.h>

#define CAP 32768
static WCHAR command[CAP], file[CAP], environment[CAP * 2];
static char bytes[sizeof(environment) * 2];

static BOOL load_environment(const WCHAR *name) {
    HANDLE h = CreateFileW(name, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING,
                           FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return FALSE;
    DWORD n = 0;
    BOOL ok = ReadFile(h, bytes, sizeof(bytes), &n, NULL);
    CloseHandle(h);
    if (!ok || n >= sizeof(bytes)) return FALSE;
    int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes, (int)n,
                                     environment, (int)ARRAYSIZE(environment) - 1);
    if (!length) return FALSE;
    environment[length] = 0;
    for (WCHAR *line = environment; *line;) {
        WCHAR *end = wcschr(line, L'\n');
        if (!end) return FALSE;
        *end = 0;
        WCHAR *eq = wcschr(line, L'=');
        if (!eq) return FALSE;
        *eq = 0;
        if (!SetEnvironmentVariableW(line, eq + 1)) return FALSE;
        line = end + 1;
    }
    return TRUE;
}

static HANDLE log_file(const WCHAR *dir, const WCHAR *channel, SECURITY_ATTRIBUTES *sa) {
    int n = swprintf(file, CAP, L"%ls\\logs\\server.%ls.log", dir, channel);
    if (n < 0 || n >= CAP) return INVALID_HANDLE_VALUE;
    return CreateFileW(file, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
                       sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, PWSTR args, int show) {
    (void)instance; (void)previous; (void)args; (void)show;
    int count = 0;
    WCHAR **argv = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!argv || count != 7 || wcscmp(argv[1], L"--env-file") ||
        !load_environment(argv[2]) || !SetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE", L"1"))
        return 1;

    int n = swprintf(command, CAP, L"\"%ls\" \"%ls\" --data-dir \"%ls\" --port %ls",
                     argv[3], argv[4], argv[5], argv[6]);
    if (n < 0 || n >= CAP) return 1;
    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                               &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    si.hStdOutput = log_file(argv[5], L"out", &sa);
    si.hStdError = log_file(argv[5], L"err", &sa);
    if (si.hStdInput == INVALID_HANDLE_VALUE || si.hStdOutput == INVALID_HANDLE_VALUE ||
        si.hStdError == INVALID_HANDLE_VALUE) return 1;

    PROCESS_INFORMATION pi;
    BOOL ok = CreateProcessW(argv[3], command, NULL, NULL, TRUE,
                             CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                             NULL, argv[5], &si, &pi);
    LocalFree(argv);
    CloseHandle(si.hStdInput);
    CloseHandle(si.hStdOutput);
    CloseHandle(si.hStdError);
    if (!ok) return 1;
    CloseHandle(pi.hThread);
    DWORD code = 1;
    if (WaitForSingleObject(pi.hProcess, INFINITE) == WAIT_OBJECT_0)
        GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hProcess);
    return (int)code;
}

#undef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellapi.h>
#include <wchar.h>

#ifndef PROC_THREAD_ATTRIBUTE_JOB_LIST
#define PROC_THREAD_ATTRIBUTE_JOB_LIST ProcThreadAttributeValue(13, FALSE, TRUE, FALSE)
#endif

#define CAP 32768
static WCHAR command[CAP], file[CAP], environment[CAP * 2];
static char bytes[sizeof(environment) * 2];

static BY_HANDLE_FILE_INFORMATION launch_file;

/* 独立起動の再試行中でも、Desktop が設定を削除・置換したら旧ホストは終了する。 */
static BOOL same_launch(const WCHAR *name) {
    HANDLE h = CreateFileW(name, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_DELETE,
                           NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return FALSE;
    BY_HANDLE_FILE_INFORMATION info;
    BOOL ok = GetFileInformationByHandle(h, &info);
    CloseHandle(h);
    return ok && info.dwVolumeSerialNumber == launch_file.dwVolumeSerialNumber &&
           info.nFileIndexHigh == launch_file.nFileIndexHigh &&
           info.nFileIndexLow == launch_file.nFileIndexLow &&
           CompareFileTime(&info.ftCreationTime, &launch_file.ftCreationTime) == 0;
}

static BOOL load_environment(const WCHAR *name) {
    HANDLE h = CreateFileW(name, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
                           FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return FALSE;
    DWORD n = 0;
    BOOL ok = GetFileInformationByHandle(h, &launch_file) &&
              ReadFile(h, bytes, sizeof(bytes), &n, NULL);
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

static LRESULT CALLBACK host_message(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_CLOSE || (msg == WM_ENDSESSION && wp)) {
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

/* 非表示のウィンドウで終了要求を受け、再起動待ちの間も処理する。 */
static DWORD wait_or_stop(HANDLE child, DWORD timeout) {
    ULONGLONG start = GetTickCount64();
    for (;;) {
        MSG msg;
        while (PeekMessageW(&msg, NULL, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) return WAIT_OBJECT_0 + 1;
            DispatchMessageW(&msg);
        }
        ULONGLONG elapsed = GetTickCount64() - start;
        if (timeout != INFINITE && elapsed >= timeout) return WAIT_TIMEOUT;
        DWORD remaining = timeout == INFINITE ? INFINITE : timeout - (DWORD)elapsed;
        DWORD count = child ? 1 : 0;
        DWORD result = MsgWaitForMultipleObjects(count, &child, FALSE, remaining, QS_ALLINPUT);
        if (result != WAIT_OBJECT_0 + count) return result;
    }
}

static DWORD supervise(WCHAR **argv, STARTUPINFOEXW *si, BOOL inherit) {
    ULONGLONG crashes[10] = {0};
    unsigned next = 0, count = 0;
    for (;;) {
        if (!same_launch(argv[2])) return 0;
        /* CreateProcessW はコマンド行を書き換え得るので毎回組み直す。 */
        int n = swprintf(command, CAP, L"\"%ls\" \"%ls\" --data-dir \"%ls\" --port %ls",
                         argv[3], argv[4], argv[5], argv[6]);
        if (n < 0 || n >= CAP) return 1;
        PROCESS_INFORMATION pi;
        DWORD flags = CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT;
        if (!CreateProcessW(argv[3], command, NULL, NULL, inherit, flags, NULL, argv[5],
                            &si->StartupInfo, &pi)) return 1;
        CloseHandle(pi.hThread);
        DWORD result = wait_or_stop(pi.hProcess, INFINITE);
        DWORD code = 0;
        BOOL exited = result == WAIT_OBJECT_0 && GetExitCodeProcess(pi.hProcess, &code);
        CloseHandle(pi.hProcess);
        if (result == WAIT_OBJECT_0 + 1) return 0;
        if (!exited) return 1;
        if (code == 0) return 0;

        ULONGLONG now = GetTickCount64();
        crashes[next] = now;
        next = (next + 1) % ARRAYSIZE(crashes);
        if (count < ARRAYSIZE(crashes)) ++count;
        if ((count == ARRAYSIZE(crashes) && now - crashes[next] <= 300000) ||
            GetFileAttributesW(argv[3]) == INVALID_FILE_ATTRIBUTES) return code;
        result = wait_or_stop(NULL, 3000);
        if (result == WAIT_OBJECT_0 + 1) return 0;
        if (result != WAIT_TIMEOUT || GetFileAttributesW(argv[3]) == INVALID_FILE_ATTRIBUTES)
            return code;
    }
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE previous, PWSTR args, int show) {
    (void)previous; (void)args; (void)show;
    int count = 0;
    WCHAR **argv = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!argv || count != 7 || wcscmp(argv[1], L"--env-file") ||
        !load_environment(argv[2]) ||
        !SetEnvironmentVariableW(L"NoDefaultCurrentDirectoryInExePath", L"1") ||
        !SetEnvironmentVariableW(L"ELECTRON_RUN_AS_NODE", L"1")) return 1;

    WNDCLASSW wc = {0};
    wc.lpfnWndProc = host_message;
    wc.hInstance = instance;
    wc.lpszClassName = L"AnyProjectsDaemonHost";
    if (!RegisterClassW(&wc) ||
        !CreateWindowExW(0, wc.lpszClassName, L"", 0, 0, 0, 0, 0,
                         NULL, NULL, instance, NULL)) return 1;

    /* ホスト自身は所属させず、強制終了時に子だけが残るのを防ぐ。 */
    HANDLE job = CreateJobObjectW(NULL, NULL);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation,
                                          &limits, sizeof(limits))) return 1;

    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    HANDLE logs[] = {log_file(argv[5], L"out", &sa), log_file(argv[5], L"err", &sa)};
    BOOL inherit = logs[0] != INVALID_HANDLE_VALUE && logs[1] != INVALID_HANDLE_VALUE;
    STARTUPINFOEXW si = {0};
    si.StartupInfo.cb = sizeof(si);
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 2, 0, &size);
    si.lpAttributeList = HeapAlloc(GetProcessHeap(), 0, size);
    if (!si.lpAttributeList ||
        !InitializeProcThreadAttributeList(si.lpAttributeList, 2, 0, &size) ||
        !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                   &job, sizeof(job), NULL, NULL)) return 1;
    if (inherit) {
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdOutput = logs[0];
        si.StartupInfo.hStdError = logs[1];
        SIZE_T bytes_used = logs[0] == logs[1] ? sizeof(HANDLE) : sizeof(logs);
        if (!UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                       logs, bytes_used, NULL, NULL)) return 1;
    }
    DWORD code = supervise(argv, &si, inherit);
    CloseHandle(job);
    DeleteProcThreadAttributeList(si.lpAttributeList);
    HeapFree(GetProcessHeap(), 0, si.lpAttributeList);
    if (logs[0] != INVALID_HANDLE_VALUE) CloseHandle(logs[0]);
    if (logs[1] != INVALID_HANDLE_VALUE && logs[0] != logs[1]) CloseHandle(logs[1]);
    LocalFree(argv);
    return (int)code;
}

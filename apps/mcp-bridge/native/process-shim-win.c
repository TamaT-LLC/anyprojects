#undef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <io.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

#ifndef PROC_THREAD_ATTRIBUTE_JOB_LIST
#define PROC_THREAD_ATTRIBUTE_JOB_LIST ProcThreadAttributeValue(13, FALSE, TRUE, FALSE)
#endif

static DWORD number(const wchar_t *s) {
    wchar_t *end;
    unsigned long long n = wcstoull(s, &end, 10);
    if (*s < L'0' || *s > L'9' || *end || n > MAXDWORD) exit(2);
    return (DWORD)n;
}

static int inspect(DWORD pid, const wchar_t *expected) {
    DWORD access = PROCESS_QUERY_LIMITED_INFORMATION;
    if (expected) access |= PROCESS_TERMINATE | SYNCHRONIZE;
    HANDLE proc = OpenProcess(access, FALSE, pid);
    if (!proc) return GetLastError() == ERROR_INVALID_PARAMETER ? 3 : 1;
    DWORD code;
    FILETIME created, exited, kernel, user;
    if (!GetExitCodeProcess(proc, &code)) return 1;
    if (code != STILL_ACTIVE) return 3;
    if (!GetProcessTimes(proc, &created, &exited, &kernel, &user)) return 1;
    ULONGLONG ticks = ((ULONGLONG)created.dwHighDateTime << 32) | created.dwLowDateTime;
    wchar_t identity[40];
    if (swprintf(identity, 40, L"win32:%llu", ticks) < 0) return 1;
    if (!expected) return wprintf(L"%ls\n", identity) < 0 ? 1 : 0;
    if (wcscmp(identity, expected)) return 4;
    if (!TerminateProcess(proc, 137)) {
        return WaitForSingleObject(proc, 0) == WAIT_OBJECT_0 ? 3 : 1;
    }
    return WaitForSingleObject(proc, 1000) == WAIT_OBJECT_0 ? 0 : 1;
}

/* libuv の同期・非同期の両方のパイプに対応する。 */
static DWORD WINAPI read_until_eof(LPVOID pipe) {
    OVERLAPPED ov = {0};
    ov.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ov.hEvent) return 1;
    for (;;) {
        char byte;
        DWORD bytes = 0;
        ResetEvent(ov.hEvent);
        if (!ReadFile(pipe, &byte, 1, &bytes, &ov)) {
            if (GetLastError() != ERROR_IO_PENDING ||
                !GetOverlappedResult(pipe, &ov, &bytes, TRUE)) break;
        }
        if (!bytes) break;
    }
    CloseHandle(ov.hEvent);
    return 0;
}

static int lock_file(const wchar_t *path, DWORD owner) {
    _setmode(_fileno(stdout), _O_BINARY);
    HANDLE file = CreateFileW(path, GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (file == INVALID_HANDLE_VALUE) return 1;
    OVERLAPPED ov = {0};
    ov.Offset = 0x7fffffff;
    if (!LockFileEx(file, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &ov)) {
        if (GetLastError() != ERROR_LOCK_VIOLATION) return 1;
        puts("BUSY");
        fflush(stdout);
        return 11;
    }
    char metadata[40];
    int len = snprintf(metadata, sizeof(metadata), "pid=%lu\n", owner);
    DWORD written;
    if (len < 0 || !WriteFile(file, metadata, (DWORD)len, &written, NULL) ||
        written != (DWORD)len || !SetEndOfFile(file)) return 1;
    puts("ACQUIRED");
    fflush(stdout);
    return (int)read_until_eof(GetStdHandle(STD_INPUT_HANDLE));
}

static wchar_t *quote_win32_arg(wchar_t *out, const wchar_t *arg) {
    *out++ = L'"';
    while (*arg) {
        size_t n = 0;
        while (*arg == L'\\') { ++arg; ++n; }
        if (!*arg || *arg == L'"') n *= 2;
        while (n--) *out++ = L'\\';
        if (!*arg) break;
        if (*arg == L'"') *out++ = L'\\';
        *out++ = *arg++;
    }
    *out++ = L'"';
    return out;
}

static HANDLE shutdown_event;
static BOOL WINAPI on_control(DWORD event) {
    if (event != CTRL_C_EVENT && event != CTRL_BREAK_EVENT &&
        event != CTRL_CLOSE_EVENT && event != CTRL_SHUTDOWN_EVENT) return FALSE;
    SetEvent(shutdown_event);
    return TRUE;
}

static BOOL wait_empty(HANDLE job, DWORD ms) {
    ULONGLONG deadline = GetTickCount64() + ms;
    for (;;) {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                                       &info, sizeof(info), NULL)) return FALSE;
        if (!info.ActiveProcesses) return TRUE;
        if (GetTickCount64() >= deadline) return FALSE;
        Sleep(10);
    }
}

static int wrap(int argc, wchar_t **argv, int fd, DWORD grace) {
    HANDLE life = (HANDLE)_get_osfhandle(fd);
    if (!SetHandleInformation(life, HANDLE_FLAG_INHERIT, 0)) return 1;
    HANDLE job = CreateJobObjectW(NULL, NULL);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
    if (!job || !SetInformationJobObject(job, JobObjectExtendedLimitInformation,
                                          &limits, sizeof(limits))) return 1;
    STARTUPINFOEXW si = {0};
    si.StartupInfo.cb = sizeof(si);
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    si.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    si.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    HANDLE stdio[] = {si.StartupInfo.hStdInput, si.StartupInfo.hStdOutput, si.StartupInfo.hStdError};
    HANDLE allowed[3];
    size_t count = 0;
    for (int i = 0; i < 3; ++i) {
        HANDLE h = stdio[i];
        if (!h || h == INVALID_HANDLE_VALUE) continue;
        size_t j = 0;
        while (j < count && allowed[j] != h) ++j;
        if (j < count) continue;
        if (h == life || !SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)) return 1;
        allowed[count++] = h;
    }
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 2, 0, &size);
    si.lpAttributeList = (LPPROC_THREAD_ATTRIBUTE_LIST)malloc(size);
    if (!si.lpAttributeList ||
        !InitializeProcThreadAttributeList(si.lpAttributeList, 2, 0, &size) ||
        !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                   &job, sizeof(job), NULL, NULL) ||
        (count && !UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                             allowed, count * sizeof(HANDLE), NULL, NULL))) return 1;
    size_t capacity = 1;
    for (int i = 0; i < argc; ++i) capacity += 3 + 2 * wcslen(argv[i]);
    wchar_t *cmd = (wchar_t *)calloc(capacity, sizeof(wchar_t));
    if (!cmd) return 1;
    wchar_t *out = cmd;
    for (int i = 0; i < argc; ++i) {
        if (i) *out++ = L' ';
        out = quote_win32_arg(out, argv[i]);
    }
    shutdown_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!shutdown_event || !SetConsoleCtrlHandler(on_control, TRUE)) return 1;
    PROCESS_INFORMATION pi = {0};
    DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT |
                  CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP;
    if (!CreateProcessW(NULL, cmd, NULL, NULL, count != 0, flags, NULL, NULL, &si.StartupInfo, &pi)) {
        fprintf(stderr, "CreateProcessW: %lu\n", GetLastError());
        return 1;
    }
    for (size_t i = 0; i < count; ++i) CloseHandle(allowed[i]);
    CloseHandle(pi.hThread);
    DeleteProcThreadAttributeList(si.lpAttributeList);
    free(si.lpAttributeList);
    free(cmd);
    HANDLE reader = CreateThread(NULL, 0, read_until_eof, life, 0, NULL);
    if (!reader) return 1;
    HANDLE events[] = {pi.hProcess, reader, shutdown_event};
    DWORD result = WaitForMultipleObjects(3, events, FALSE, INFINITE);
    DWORD code = 137;
    if (result != WAIT_OBJECT_0 && !wait_empty(job, grace)) {
        TerminateJobObject(job, 137);
        wait_empty(job, 500);
    } else if (!GetExitCodeProcess(pi.hProcess, &code)) {
        code = 1;
    }
    CloseHandle(job);
    CloseHandle(pi.hProcess);
    CloseHandle(reader);
    return (int)code;
}

int wmain(int argc, wchar_t **argv) {
    if (argc == 3 && !wcscmp(argv[1], L"--inspect")) return inspect(number(argv[2]), NULL);
    if (argc == 4 && !wcscmp(argv[1], L"--kill-verified")) return inspect(number(argv[2]), argv[3]);
    if (argc >= 3 && !wcscmp(argv[1], L"--flock")) {
        if (argc == 3) return lock_file(argv[2], GetCurrentProcessId());
        if (argc == 5 && !wcscmp(argv[3], L"--owner-pid")) return lock_file(argv[2], number(argv[4]));
        return 2;
    }
    int fd = 3;
    DWORD grace = 5000;
    for (int i = 1; i + 1 < argc; i += 2) {
        if (!wcscmp(argv[i], L"--")) return wrap(argc - i - 1, argv + i + 1, fd, grace);
        if (!wcscmp(argv[i], L"--lifeline-fd")) fd = (int)number(argv[i + 1]);
        else if (!wcscmp(argv[i], L"--grace-ms")) grace = number(argv[i + 1]);
        else return 2;
    }
    return 2;
}

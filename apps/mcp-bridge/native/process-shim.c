/*
 * AnyProjects native process-shim (macOS-first POSIX binary).
 *
 * Modes:
 *   1. Process wrapper (default):
 *        process-shim [--lifeline-fd <fd>] [--grace-ms <ms>] -- <cmd> [args...]
 *      - Calls setsid() to establish an isolated session & process group (pgid == pid).
 *      - Marks lifeline_fd with FD_CLOEXEC and closes it in the child before execvp()
 *        so neither child nor grandchildren inherit the lifeline descriptor.
 *      - Passes stdin/stdout/stderr through transparently to the target command.
 *      - Monitors lifeline_fd for EOF (parent crash / SIGKILL / explicit close) and
 *        SIGTERM/SIGINT/SIGHUP. On trigger, sends kill(-pgid, SIGTERM), waits up to
 *        grace_ms (default 5000ms) for the entire process group to exit, and escalates
 *        to SIGKILL if any member survives.
 *
 *   2. Non-blocking exclusive flock holder:
 *        process-shim --flock <lock-path> [--owner-pid <pid>]
 *      - Acquires flock(fd, LOCK_EX | LOCK_NB) on <lock-path>.
 *      - Prints "BUSY\n" and exits 11 if another instance already holds the lock.
 *      - Prints "ACQUIRED\n" and holds the lock until stdin reaches EOF (parent exit
 *        or SIGKILL) or a termination signal arrives, then exits so the kernel
 *        atomically releases the lock with zero stale lock files.
 */

#ifdef __APPLE__
#define _DARWIN_C_SOURCE 1
#else
#define _POSIX_C_SOURCE 200809L
#define _XOPEN_SOURCE 700
#endif

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#ifdef __APPLE__
#include <libproc.h>
#include <sys/event.h>
#include <sys/proc.h>
#include <sys/proc_info.h>
#else
#include <ctype.h>
#include <dirent.h>
#include <poll.h>
#ifdef __linux__
#include <sys/prctl.h>
#endif
#endif

#define DEFAULT_LIFELINE_FD 3
#define DEFAULT_GRACE_MS 5000ULL
#define MAX_GRACE_MS 600000ULL
#define SHUTDOWN_POLL_INITIAL_MS 5ULL
#define SHUTDOWN_POLL_MS 25ULL
#define KILL_DRAIN_MS 300ULL

#define EXIT_USAGE 2
#define EXIT_LOCK_BUSY 11
#define EXIT_LOCK_ERROR 12

static volatile sig_atomic_t g_flock_stop = 0;

static void flock_signal_handler(int signo) {
    (void)signo;
    g_flock_stop = 1;
}

static uint64_t monotonic_now_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return ((uint64_t)ts.tv_sec * 1000ULL) + ((uint64_t)ts.tv_nsec / 1000000ULL);
}

static int parse_nonneg_long(const char *str, long *out) {
    if (str == NULL || *str == '\0') {
        return -1;
    }
    char *end = NULL;
    errno = 0;
    long val = strtol(str, &end, 10);
    if (errno != 0 || end == str || *end != '\0' || val < 0) {
        return -1;
    }
    *out = val;
    return 0;
}

static int status_to_exit_code(int status) {
    if (WIFEXITED(status)) {
        return WEXITSTATUS(status);
    }
    if (WIFSIGNALED(status)) {
        return 128 + WTERMSIG(status);
    }
    return 1;
}

static int run_flock_mode(const char *lock_path, long owner_pid) {
    signal(SIGPIPE, SIG_IGN);

    int fd = open(lock_path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (fd < 0) {
        fprintf(stderr, "process-shim: open(%s) failed: %s\n", lock_path, strerror(errno));
        return EXIT_LOCK_ERROR;
    }

    if (flock(fd, LOCK_EX | LOCK_NB) < 0) {
        int err = errno;
        close(fd);
        if (err == EWOULDBLOCK || err == EAGAIN) {
            fputs("BUSY\n", stdout);
            fflush(stdout);
            return EXIT_LOCK_BUSY;
        }
        fprintf(stderr, "process-shim: flock(%s) failed: %s\n", lock_path, strerror(err));
        return EXIT_LOCK_ERROR;
    }

    /* Record owner metadata for diagnostics while holding the authoritative flock. */
    if (ftruncate(fd, 0) == 0 && lseek(fd, 0, SEEK_SET) == 0) {
        char meta[128];
        long effective_pid = owner_pid > 0 ? owner_pid : (long)getppid();
        int len = snprintf(meta, sizeof(meta), "pid=%ld\nholder_pid=%ld\n",
                           effective_pid, (long)getpid());
        if (len > 0) {
            ssize_t ignored = write(fd, meta, (size_t)len);
            (void)ignored;
        }
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = flock_signal_handler;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0; /* No SA_RESTART so read() unblocks on signal */
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGHUP, &sa, NULL);

    fputs("ACQUIRED\n", stdout);
    fflush(stdout);

    /* Hold lock until parent closes stdin (or dies/SIGKILLs) or we receive a signal. */
    char buf[64];
    while (!g_flock_stop) {
        ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
        if (n == 0) {
            break;
        }
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            break;
        }
    }

    /* Do NOT unlink lock_path; exiting closes fd and atomically releases flock. */
    close(fd);
    return 0;
}

#ifdef __APPLE__
static int has_other_pgrp_members(pid_t pgid, pid_t self_pid) {
    pid_t stack_pids[128];
    pid_t *pids = stack_pids;
    int cap = (int)(sizeof(stack_pids) / sizeof(stack_pids[0]));

    int bytes = proc_listpids(PROC_PGRP_ONLY, (uint32_t)pgid, pids, (int)sizeof(stack_pids));
    if (bytes <= 0) {
        return 0;
    }

    int count = bytes / (int)sizeof(pid_t);
    if (count >= cap) {
        int needed = proc_listpids(PROC_PGRP_ONLY, (uint32_t)pgid, NULL, 0);
        if (needed > bytes) {
            int alloc_bytes = needed + (int)(32 * sizeof(pid_t));
            pid_t *heap_pids = (pid_t *)malloc((size_t)alloc_bytes);
            if (heap_pids != NULL) {
                pids = heap_pids;
                bytes = proc_listpids(PROC_PGRP_ONLY, (uint32_t)pgid, pids, alloc_bytes);
                count = bytes > 0 ? bytes / (int)sizeof(pid_t) : 0;
            }
        }
    }

    int found = 0;
    for (int i = 0; i < count; i++) {
        pid_t p = pids[i];
        if (p <= 0 || p == self_pid) {
            continue;
        }
        struct proc_bsdinfo info;
        int ret = proc_pidinfo(p, PROC_PIDTBSDINFO, 0, &info, (int)sizeof(info));
        if (ret == (int)sizeof(info)) {
            if (info.pbi_status == SZOMB) {
                continue;
            }
            found = 1;
            break;
        }
        if (kill(p, 0) == 0 || errno == EPERM) {
            found = 1;
            break;
        }
    }

    if (pids != stack_pids) {
        free(pids);
    }
    return found;
}
#else
/* 直接の子の終了コードだけを保存し、養子のゾンビも残さない。 */
static int reap_children(pid_t child_pid, int *child_reaped, int *child_exit_code) {
    int status;
    pid_t reaped;
    while ((reaped = waitpid(-1, &status, WNOHANG)) > 0) {
        if (reaped == child_pid) {
            *child_reaped = 1;
            *child_exit_code = status_to_exit_code(status);
        }
    }
    return reaped < 0 && errno == ECHILD;
}

/* shim 自身がグループリーダーなので、SIGKILL は同じグループの各メンバーに送る。
 * 別セッションの養子はグループ単位で停止する。signo == 0 は確認のみ。 */
static int sweep_members(pid_t pgid, pid_t self_pid, int signo) {
    DIR *dir = opendir("/proc");
    if (dir == NULL) {
        return kill(-pgid, 0) == 0 || errno != ESRCH;
    }
    pid_t *notified = NULL;
    size_t count = 0;
    int found = 0;
    struct dirent *ent;
    while ((ent = readdir(dir)) != NULL) {
        long val;
        if (!isdigit((unsigned char)ent->d_name[0]) ||
            parse_nonneg_long(ent->d_name, &val) != 0 || val <= 1 || val == self_pid) {
            continue;
        }
        char path[64];
        snprintf(path, sizeof(path), "/proc/%ld/stat", val);
        int fd = open(path, O_RDONLY | O_CLOEXEC);
        if (fd < 0) {
            continue;
        }
        char buf[512];
        ssize_t n = read(fd, buf, sizeof(buf) - 1);
        close(fd);
        if (n <= 0) {
            continue;
        }
        buf[n] = '\0';
        char *end = strrchr(buf, ')');
        char state;
        long parent, group;
        if (!end || sscanf(end + 1, " %c %ld %ld", &state, &parent, &group) != 3 ||
            state == 'Z' || state == 'X' || (group != pgid && parent != self_pid)) {
            continue;
        }
        found = 1;
        if (signo == 0) {
            break;
        }
        if (getpgid((pid_t)val) != group) {
            continue;
        }
        if (group == pgid) {
            /* 元のグループには開始時に一括で SIGTERM を送信済み。 */
            if (signo == SIGKILL) {
                (void)kill((pid_t)val, SIGKILL);
            }
        } else if (group > 1) {
            if (signo == SIGTERM) {
                size_t i = 0;
                while (i < count && notified[i] != group) {
                    i++;
                }
                if (i < count) {
                    continue;
                }
                pid_t *next = realloc(notified, (count + 1) * sizeof(*next));
                if (next == NULL) {
                    continue; /* メモリ不足時は期限後の SIGKILL で回収する。 */
                }
                notified = next;
                notified[count++] = (pid_t)group;
            }
            (void)kill(-(pid_t)group, signo);
        } else {
            (void)kill((pid_t)val, signo);
        }
    }
    free(notified);
    closedir(dir);
    return found;
}
#endif

static int drain_lifeline_nonblock(int lifeline_fd) {
    char buf[256];
    for (;;) {
        ssize_t n = read(lifeline_fd, buf, sizeof(buf));
        if (n > 0) {
            continue;
        }
        if (n == 0) {
            return 1; /* EOF */
        }
        if (errno == EINTR) {
            continue;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            return 0; /* Still open, no more buffered bytes */
        }
        return 1; /* Broken pipe / error -> treat as closed */
    }
}

static void print_usage(void) {
    fputs("Usage:\n"
          "  process-shim [--lifeline-fd <fd>] [--grace-ms <ms>] -- <cmd> [args...]\n"
          "  process-shim --flock <lock-path> [--owner-pid <pid>]\n",
          stderr);
}

int main(int argc, char **argv) {
    int lifeline_fd = DEFAULT_LIFELINE_FD;
    uint64_t grace_ms = DEFAULT_GRACE_MS;
    const char *flock_path = NULL;
    long owner_pid = 0;

    int i = 1;
    while (i < argc) {
        const char *arg = argv[i];
        if (strcmp(arg, "--") == 0) {
            i++;
            break;
        }
        if (strcmp(arg, "--flock") == 0) {
            if (i + 1 >= argc) {
                print_usage();
                return EXIT_USAGE;
            }
            flock_path = argv[i + 1];
            i += 2;
            continue;
        }
        if (strcmp(arg, "--owner-pid") == 0) {
            if (i + 1 >= argc || parse_nonneg_long(argv[i + 1], &owner_pid) != 0) {
                print_usage();
                return EXIT_USAGE;
            }
            i += 2;
            continue;
        }
        if (strcmp(arg, "--lifeline-fd") == 0) {
            long parsed = 0;
            if (i + 1 >= argc || parse_nonneg_long(argv[i + 1], &parsed) != 0 ||
                parsed < 3 || parsed > INT_MAX) {
                fprintf(stderr, "process-shim: invalid --lifeline-fd\n");
                return EXIT_USAGE;
            }
            lifeline_fd = (int)parsed;
            i += 2;
            continue;
        }
        if (strcmp(arg, "--grace-ms") == 0) {
            long parsed = 0;
            if (i + 1 >= argc || parse_nonneg_long(argv[i + 1], &parsed) != 0 ||
                (uint64_t)parsed > MAX_GRACE_MS) {
                fprintf(stderr, "process-shim: invalid --grace-ms\n");
                return EXIT_USAGE;
            }
            grace_ms = (uint64_t)parsed;
            i += 2;
            continue;
        }
        if (arg[0] == '-') {
            fprintf(stderr, "process-shim: unknown option: %s\n", arg);
            print_usage();
            return EXIT_USAGE;
        }
        break;
    }

    if (flock_path != NULL) {
        return run_flock_mode(flock_path, owner_pid);
    }

    if (i >= argc) {
        print_usage();
        return EXIT_USAGE;
    }
    char **cmd_argv = &argv[i];

    /* Verify lifeline fd is valid and set FD_CLOEXEC so child/grandchildren never inherit it. */
    int fd_flags = fcntl(lifeline_fd, F_GETFD);
    if (fd_flags < 0) {
        fprintf(stderr, "process-shim: lifeline fd %d is not open: %s\n",
                lifeline_fd, strerror(errno));
        return EXIT_USAGE;
    }
    if (fcntl(lifeline_fd, F_SETFD, fd_flags | FD_CLOEXEC) < 0) {
        fprintf(stderr, "process-shim: fcntl(FD_CLOEXEC) on fd %d failed: %s\n",
                lifeline_fd, strerror(errno));
        return 126;
    }

    /* Create isolated session & process group (pgid == pid). */
    if (setsid() < 0 && errno != EPERM) {
        fprintf(stderr, "process-shim: setsid() failed: %s\n", strerror(errno));
        return 126;
    }

    pid_t my_pid = getpid();
    pid_t my_pgid = getpgrp();

    signal(SIGPIPE, SIG_IGN);

    /* Block managed signals prior to fork() so kqueue/sigwait catches them race-free. */
    sigset_t block_set;
    sigset_t orig_mask;
    sigemptyset(&block_set);
    sigaddset(&block_set, SIGTERM);
    sigaddset(&block_set, SIGINT);
    sigaddset(&block_set, SIGHUP);
    sigaddset(&block_set, SIGCHLD);
    if (sigprocmask(SIG_BLOCK, &block_set, &orig_mask) < 0) {
        fprintf(stderr, "process-shim: sigprocmask() failed: %s\n", strerror(errno));
        return 126;
    }

#ifdef __linux__
    if (prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) < 0 ||
        access("/proc/self/stat", R_OK) != 0) {
        fprintf(stderr, "process-shim: subreaper setup failed: %s\n", strerror(errno));
        return 126;
    }
#endif
    pid_t child_pid = fork();
    if (child_pid < 0) {
        fprintf(stderr, "process-shim: fork() failed: %s\n", strerror(errno));
        return 126;
    }

    if (child_pid == 0) {
        /* Child: restore default signal state, close lifeline fd, preserve stdin/stdout/stderr. */
        sigprocmask(SIG_SETMASK, &orig_mask, NULL);
        signal(SIGPIPE, SIG_DFL);
        close(lifeline_fd);
        execvp(cmd_argv[0], cmd_argv);
        int exec_err = errno;
        fprintf(stderr, "process-shim: execvp(%s) failed: %s\n",
                cmd_argv[0], strerror(exec_err));
        _exit(exec_err == ENOENT ? 127 : 126);
    }

    /* Parent: detach own fd 0/1 from target stdio pipes so child EOF propagates immediately. */
    int devnull = open("/dev/null", O_RDWR | O_CLOEXEC);
    if (devnull >= 0) {
        (void)dup2(devnull, STDIN_FILENO);
        (void)dup2(devnull, STDOUT_FILENO);
        if (devnull > STDERR_FILENO && devnull != lifeline_fd) {
            close(devnull);
        }
    }

    /* Set non-blocking mode on lifeline_fd for safe draining. */
    int fl = fcntl(lifeline_fd, F_GETFL);
    if (fl >= 0) {
        (void)fcntl(lifeline_fd, F_SETFL, fl | O_NONBLOCK);
    }

    int child_reaped = 0;
    int child_exit_code = 0;
    int shutting_down = 0;
    int lifeline_open = 1;
    uint64_t deadline_ms = 0;

#ifdef __APPLE__
    int kq = kqueue();
    if (kq < 0) {
        fprintf(stderr, "process-shim: kqueue() failed: %s\n", strerror(errno));
        kill(-my_pgid, SIGKILL);
        _exit(126);
    }

    struct kevent changes[5];
    EV_SET(&changes[0], (uintptr_t)lifeline_fd, EVFILT_READ, EV_ADD, 0, 0, NULL);
    EV_SET(&changes[1], (uintptr_t)SIGTERM, EVFILT_SIGNAL, EV_ADD, 0, 0, NULL);
    EV_SET(&changes[2], (uintptr_t)SIGINT, EVFILT_SIGNAL, EV_ADD, 0, 0, NULL);
    EV_SET(&changes[3], (uintptr_t)SIGHUP, EVFILT_SIGNAL, EV_ADD, 0, 0, NULL);
    EV_SET(&changes[4], (uintptr_t)SIGCHLD, EVFILT_SIGNAL, EV_ADD, 0, 0, NULL);
    if (kevent(kq, changes, 5, NULL, 0, NULL) < 0) {
        fprintf(stderr, "process-shim: kevent register failed: %s\n", strerror(errno));
        close(kq);
        kill(-my_pgid, SIGKILL);
        _exit(126);
    }

    uint64_t shutdown_poll_ms = SHUTDOWN_POLL_INITIAL_MS;

    for (;;) {
        if (!child_reaped) {
            int status = 0;
            pid_t w = waitpid(child_pid, &status, WNOHANG);
            if (w == child_pid) {
                child_reaped = 1;
                child_exit_code = status_to_exit_code(status);
                if (!shutting_down) {
                    if (!has_other_pgrp_members(my_pgid, my_pid)) {
                        close(kq);
                        if (lifeline_open) {
                            close(lifeline_fd);
                        }
                        return child_exit_code;
                    }
                    shutting_down = 1;
                    (void)kill(-my_pgid, SIGTERM);
                    deadline_ms = monotonic_now_ms() + grace_ms;
                }
            } else if (w < 0 && errno == ECHILD) {
                child_reaped = 1;
            }
        }

        if (shutting_down) {
            if (child_reaped && !has_other_pgrp_members(my_pgid, my_pid)) {
                close(kq);
                if (lifeline_open) {
                    close(lifeline_fd);
                }
                return child_exit_code;
            }
            uint64_t now = monotonic_now_ms();
            if (now >= deadline_ms) {
                /* Atomically terminate the entire process group (child, grandchildren, shim). */
                (void)kill(-my_pgid, SIGKILL);
                _exit(137);
            }
        }

        struct timespec timeout_val;
        struct timespec *timeout_ptr = NULL;
        if (shutting_down) {
            uint64_t now = monotonic_now_ms();
            uint64_t remaining = now < deadline_ms ? (deadline_ms - now) : 0;
            uint64_t wait_ms = remaining < shutdown_poll_ms ? remaining : shutdown_poll_ms;
            timeout_val.tv_sec = (time_t)(wait_ms / 1000ULL);
            timeout_val.tv_nsec = (long)((wait_ms % 1000ULL) * 1000000ULL);
            timeout_ptr = &timeout_val;
            if (shutdown_poll_ms < SHUTDOWN_POLL_MS) {
                shutdown_poll_ms *= 2;
                if (shutdown_poll_ms > SHUTDOWN_POLL_MS) {
                    shutdown_poll_ms = SHUTDOWN_POLL_MS;
                }
            }
        }

        struct kevent events[8];
        int nev = kevent(kq, NULL, 0, events, 8, timeout_ptr);
        if (nev < 0) {
            if (errno == EINTR) {
                continue;
            }
            break;
        }

        for (int e = 0; e < nev; e++) {
            struct kevent *ev = &events[e];
            if (ev->filter == EVFILT_READ && (int)ev->ident == lifeline_fd) {
                int eof = drain_lifeline_nonblock(lifeline_fd);
                if (eof || (ev->flags & EV_EOF)) {
                    struct kevent del_ev;
                    EV_SET(&del_ev, (uintptr_t)lifeline_fd, EVFILT_READ, EV_DELETE, 0, 0, NULL);
                    (void)kevent(kq, &del_ev, 1, NULL, 0, NULL);
                    close(lifeline_fd);
                    lifeline_open = 0;
                    if (!shutting_down) {
                        shutting_down = 1;
                        (void)kill(-my_pgid, SIGTERM);
                        deadline_ms = monotonic_now_ms() + grace_ms;
                    }
                }
            } else if (ev->filter == EVFILT_SIGNAL) {
                int signo = (int)ev->ident;
                if ((signo == SIGTERM || signo == SIGINT || signo == SIGHUP) && !shutting_down) {
                    shutting_down = 1;
                    (void)kill(-my_pgid, SIGTERM);
                    deadline_ms = monotonic_now_ms() + grace_ms;
                }
            }
        }
    }

    close(kq);
    if (lifeline_open) {
        close(lifeline_fd);
    }
    return child_exit_code;
#else
    int escalated_sigkill = 0;
    int clean_exit_before_kill = 0;
    for (;;) {
        int no_children = reap_children(child_pid, &child_reaped, &child_exit_code);
        if (!shutting_down) {
            sigset_t pend;
            int signaled = sigpending(&pend) == 0 &&
                (sigismember(&pend, SIGTERM) == 1 ||
                 sigismember(&pend, SIGINT) == 1 ||
                 sigismember(&pend, SIGHUP) == 1);
            if (child_reaped || !lifeline_open || signaled) {
                shutting_down = 1;
                deadline_ms = monotonic_now_ms() + grace_ms;
                (void)kill(-my_pgid, SIGTERM);
                (void)sweep_members(my_pgid, my_pid, SIGTERM);
            }
        }

        if (shutting_down) {
            int members = sweep_members(my_pgid, my_pid, escalated_sigkill ? SIGKILL : 0);
            int drained = child_reaped && no_children && !members;
            uint64_t now = monotonic_now_ms();
            if (!escalated_sigkill && !drained && now >= deadline_ms) {
                escalated_sigkill = 1;
                clean_exit_before_kill = child_reaped && child_exit_code == 0;
                deadline_ms = now + KILL_DRAIN_MS;
                if (!child_reaped) {
                    (void)kill(child_pid, SIGKILL);
                }
                (void)sweep_members(my_pgid, my_pid, SIGKILL);
            }
            if (drained || (escalated_sigkill && now >= deadline_ms)) {
                if (escalated_sigkill) {
                    /* 直前の走査中に再親子化された子も最後に回収する。 */
                    (void)sweep_members(my_pgid, my_pid, SIGKILL);
                    (void)reap_children(child_pid, &child_reaped, &child_exit_code);
                    if (!clean_exit_before_kill) {
                        return 128 + SIGKILL;
                    }
                }
                return child_exit_code;
            }
        }
        struct pollfd pfd;
        pfd.fd = lifeline_open ? lifeline_fd : -1;
        pfd.events = POLLIN | POLLHUP;
        pfd.revents = 0;
        int timeout_ms = (int)SHUTDOWN_POLL_MS;
        if (shutting_down) {
            uint64_t now = monotonic_now_ms();
            uint64_t remaining = now < deadline_ms ? (deadline_ms - now) : 0;
            uint64_t wait_ms = remaining < SHUTDOWN_POLL_MS ? remaining : SHUTDOWN_POLL_MS;
            timeout_ms = wait_ms > 0 ? (int)wait_ms : (int)SHUTDOWN_POLL_INITIAL_MS;
        }
        int ret = poll(&pfd, lifeline_open ? 1 : 0, timeout_ms);
        if (ret > 0 && lifeline_open && (pfd.revents & (POLLIN | POLLHUP | POLLERR))) {
            if (drain_lifeline_nonblock(lifeline_fd) || (pfd.revents & (POLLHUP | POLLERR))) {
                close(lifeline_fd);
                lifeline_open = 0;
            }
        }
    }
#endif
}

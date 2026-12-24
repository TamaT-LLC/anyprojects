#include <sys/types.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <stdio.h>
#include <unistd.h>

// fd 3 は受理済みの UDS。通信内容やコマンド引数は読み取らない。
int main(void) {
    pid_t pid;
    uid_t uid;
    gid_t gid;
    socklen_t len = sizeof(pid);
    if (getpeereid(3, &uid, &gid) != 0 || uid != getuid() ||
        getsockopt(3, SOL_LOCAL, LOCAL_PEERPID, &pid, &len) != 0 ||
        len != sizeof(pid) || pid <= 1) {
        return 1;
    }
    return printf("%d\n", (int)pid) < 0 ? 1 : 0;
}

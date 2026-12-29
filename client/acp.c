#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <uuid/uuid.h>

extern char **environ;

enum { FrameLimit = 1024 * 1024 };

typedef struct {
    pid_t pid;
    int fd;
    char *buffer;
    size_t used;
    size_t capacity;
} Acp;

static volatile sig_atomic_t stopping;

static void stop_handler(int signal) {
    (void)signal;
    stopping = 1;
}

int32_t spool_acp_install_shutdown(void) {
    struct sigaction action = { .sa_handler = stop_handler };
    sigemptyset(&action.sa_mask);
    return sigaction(SIGTERM, &action, NULL) == 0 && sigaction(SIGINT, &action, NULL) == 0;
}

int32_t spool_acp_stopping(void) {
    return stopping;
}

void spool_acp_instance(unsigned char *out, size_t len) {
    if (len != 36) return;
    uuid_t value;
    char text[37];
    uuid_generate_random(value);
    uuid_unparse_lower(value, text);
    memcpy(out, text, len);
}

static int spawn_agent(pid_t *pid, const char *executable, const char *cwd, int fd) {
    posix_spawn_file_actions_t files;
    if (posix_spawn_file_actions_init(&files)) return 0;
    posix_spawnattr_t attrs;
    if (posix_spawnattr_init(&attrs)) {
        posix_spawn_file_actions_destroy(&files);
        return 0;
    }
    sigset_t defaults, mask;
    sigemptyset(&mask);
    sigemptyset(&defaults);
    sigaddset(&defaults, SIGPIPE);
    sigaddset(&defaults, SIGTERM);
    sigaddset(&defaults, SIGINT);
    char *const args[] = {
        (char *)executable, "acp", "--process-per-session", "--disable-telemetry", NULL,
    };
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    int cwd_error = posix_spawn_file_actions_addchdir_np(&files, cwd);
#pragma clang diagnostic pop
    int ok = !cwd_error &&
        !posix_spawn_file_actions_adddup2(&files, fd, STDIN_FILENO) &&
        !posix_spawn_file_actions_adddup2(&files, fd, STDOUT_FILENO) &&
        !posix_spawn_file_actions_addopen(&files, STDERR_FILENO, "/dev/null", O_WRONLY, 0) &&
        !posix_spawnattr_setflags(&attrs, POSIX_SPAWN_CLOEXEC_DEFAULT | POSIX_SPAWN_SETPGROUP |
            POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK) &&
        !posix_spawnattr_setpgroup(&attrs, 0) &&
        !posix_spawnattr_setsigdefault(&attrs, &defaults) &&
        !posix_spawnattr_setsigmask(&attrs, &mask) &&
        !posix_spawn(pid, executable, &files, &attrs, args, environ);
    posix_spawnattr_destroy(&attrs);
    posix_spawn_file_actions_destroy(&files);
    return ok;
}

uint64_t spool_acp_open(const char *executable, const char *cwd) {
    Acp *acp = calloc(1, sizeof *acp);
    if (!acp) return 0;
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) != 0) {
        free(acp);
        return 0;
    }
    int ok = fcntl(pair[0], F_SETFD, FD_CLOEXEC) == 0 &&
        fcntl(pair[1], F_SETFD, FD_CLOEXEC) == 0 &&
        fcntl(pair[0], F_SETFL, O_NONBLOCK) == 0 &&
        spawn_agent(&acp->pid, executable, cwd, pair[1]);
    close(pair[1]);
    if (!ok) {
        close(pair[0]);
        free(acp);
        return 0;
    }
    acp->fd = pair[0];
    return (uintptr_t)acp;
}

int32_t spool_acp_alive(uint64_t handle) {
    Acp *acp = (Acp *)(uintptr_t)handle;
    struct pollfd fd = { .fd = acp->fd, .events = POLLIN };
    int count;
    do {
        count = poll(&fd, 1, 0);
    } while (count < 0 && errno == EINTR);
    return count >= 0 && !(fd.revents & (POLLERR | POLLHUP | POLLNVAL));
}

int32_t spool_acp_send(uint64_t handle, const unsigned char *bytes, size_t len) {
    Acp *acp = (Acp *)(uintptr_t)handle;
    uint64_t deadline = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + 250000000;
    int32_t failed = 0;
    // Continue from the unsent suffix. If the deadline expires after a partial
    // write, the caller must close this connection and never replay the prompt.
    while (len) {
        ssize_t written = send(acp->fd, bytes, len, 0);
        if (written < 0 && errno == EINTR) continue;
        if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            uint64_t now = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
            if (now >= deadline) return failed;
            struct pollfd fd = { .fd = acp->fd, .events = POLLOUT };
            int ready = poll(&fd, 1, (int)((deadline - now + 999999) / 1000000));
            if (ready < 0 && errno == EINTR) continue;
            if (ready <= 0 || !(fd.revents & POLLOUT) || (fd.revents & (POLLERR | POLLHUP | POLLNVAL))) return failed;
            continue;
        }
        if (written <= 0) return failed;
        failed = -1;
        bytes += written;
        len -= (size_t)written;
    }
    return 1;
}

int32_t spool_acp_next(uint64_t handle) {
    Acp *acp = (Acp *)(uintptr_t)handle;
    size_t checked = 0;
    for (;;) {
        if (acp->used > checked) {
            char *end = memchr(acp->buffer + checked, '\n', acp->used - checked);
            if (end) return (int32_t)(end - acp->buffer + 1);
        }
        checked = acp->used;
        if (checked == FrameLimit) return -1;
        char input[8192];
        size_t limit = FrameLimit - checked;
        ssize_t count = read(acp->fd, input, limit < sizeof input ? limit : sizeof input);
        if (count == 0) return -1;
        if (count < 0) {
            if (errno == EINTR) continue;
            return errno == EAGAIN || errno == EWOULDBLOCK ? 0 : -1;
        }
        if ((size_t)count + checked > acp->capacity) {
            size_t capacity = acp->capacity * 2;
            if (capacity < (size_t)count + checked) capacity = (size_t)count + checked;
            if (capacity > FrameLimit) capacity = FrameLimit;
            char *buffer = realloc(acp->buffer, capacity);
            if (!buffer) return -1;
            acp->buffer = buffer;
            acp->capacity = capacity;
        }
        memcpy(acp->buffer + checked, input, (size_t)count);
        acp->used += (size_t)count;
    }
}

void spool_acp_read(uint64_t handle, unsigned char *bytes, size_t len) {
    Acp *acp = (Acp *)(uintptr_t)handle;
    if (len > acp->used) return;
    memcpy(bytes, acp->buffer, len);
    acp->used -= len;
    memmove(acp->buffer, acp->buffer + len, acp->used);
}

void spool_acp_close(uint64_t handle) {
    Acp *acp = (Acp *)(uintptr_t)handle;
    // ACP receives session/cancel before this fallback. Do not leave a child
    // or its session worker running with access to the workspace after revocation.
    close(acp->fd);
    kill(-acp->pid, SIGKILL);
    while (waitpid(acp->pid, NULL, 0) < 0 && errno == EINTR) {}
    free(acp->buffer);
    free(acp);
}

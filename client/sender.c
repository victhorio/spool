#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>

uint64_t spool_peer_pid(int32_t fd) {
    pid_t pid = 0;
    socklen_t size = sizeof pid;
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &size) != 0 ||
        size != sizeof pid || pid <= 0) return 0;
    return (uint64_t)pid;
}

void spool_sender_random(unsigned char *bytes, size_t size) {
    arc4random_buf(bytes, size);
}

typedef struct {
    unsigned char session[36];
    unsigned char capability[64];
} Sender;

// Shared by the ACP owner and the IPC workers. No entry survives daemon exit.
static Sender senders[100];
static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;

static Sender *find_sender(const unsigned char *session) {
    for (size_t i = 0; i < sizeof senders / sizeof *senders; i++) {
        if (memcmp(senders[i].session, session, sizeof senders[i].session) == 0) return &senders[i];
    }
    return NULL;
}

int32_t spool_sender_bind(const unsigned char *session, size_t session_len,
                          const unsigned char *capability, size_t capability_len) {
    if (session_len != sizeof senders[0].session || capability_len != sizeof senders[0].capability) return 0;
    const unsigned char vacant[36] = {0};
    pthread_mutex_lock(&mutex);
    Sender *slot = find_sender(session) ? NULL : find_sender(vacant);
    if (slot) {
        memcpy(slot->session, session, sizeof slot->session);
        memcpy(slot->capability, capability, sizeof slot->capability);
    }
    pthread_mutex_unlock(&mutex);
    return slot != NULL;
}

int32_t spool_sender_matches(const unsigned char *session, size_t session_len,
                             const unsigned char *capability, size_t capability_len) {
    if (session_len != sizeof senders[0].session || capability_len != sizeof senders[0].capability) return 0;
    pthread_mutex_lock(&mutex);
    Sender *slot = find_sender(session);
    int matches = slot && timingsafe_bcmp(slot->capability, capability, sizeof slot->capability) == 0;
    pthread_mutex_unlock(&mutex);
    return matches;
}

void spool_sender_revoke(const unsigned char *session, size_t session_len,
                         const unsigned char *capability, size_t capability_len) {
    if (session_len != sizeof senders[0].session || capability_len != sizeof senders[0].capability) return;
    pthread_mutex_lock(&mutex);
    Sender *slot = find_sender(session);
    if (slot && timingsafe_bcmp(slot->capability, capability, sizeof slot->capability) == 0) {
        memset(slot, 0, sizeof *slot);
    }
    pthread_mutex_unlock(&mutex);
}

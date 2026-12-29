#include <fcntl.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

// The fixture advances only the daemon's elapsed-time clock. The archive and
// subprocesses keep real time, so delivery deadlines and request IDs still agree.
static const _Atomic uint64_t *offset;

__attribute__((constructor))
static void open_offset(void) {
    const char *path = getenv("SPOOL_FIXTURE_CLOCK");
    if (path == NULL) return;
    int fd = open(path, O_RDONLY);
    if (fd < 0) abort();
    offset = mmap(NULL, sizeof(*offset), PROT_READ, MAP_SHARED, fd, 0);
    close(fd);
    if (offset == MAP_FAILED) abort();
    unsetenv("SPOOL_FIXTURE_CLOCK");
    unsetenv("DYLD_INSERT_LIBRARIES");
}

static uint64_t fixture_gettime_nsec(clockid_t clock) {
    uint64_t now = clock_gettime_nsec_np(clock);
    if (clock == CLOCK_UPTIME_RAW && offset != NULL) {
        now += atomic_load_explicit(offset, memory_order_relaxed);
    }
    return now;
}

__attribute__((used, section("__DATA,__interpose")))
static const struct {
    uint64_t (*replacement)(clockid_t);
    uint64_t (*original)(clockid_t);
} clock_interpose = {fixture_gettime_nsec, clock_gettime_nsec_np};

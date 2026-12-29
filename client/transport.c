#include <curl/curl.h>
#include <CommonCrypto/CommonDigest.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

// Each Blood worker owns an easy handle and its response buffer.
typedef struct {
    CURL *easy;
    unsigned char *bytes;
    size_t len;
    size_t cap;
    size_t limit;
    int socket;
    int started;
    int too_large;
    int file;
    const char *reader;
} Http;

int32_t spool_http_init(void) {
    return curl_global_init(CURL_GLOBAL_DEFAULT);
}

uint64_t spool_http_open(void) {
    Http *http = calloc(1, sizeof *http);
    if (!http) return 0;
    http->easy = curl_easy_init();
    if (!http->easy) {
        free(http);
        return 0;
    }
    return (uintptr_t)http;
}

void spool_http_close(uint64_t handle) {
    Http *http = (Http *)(uintptr_t)handle;
    curl_easy_cleanup(http->easy);
    free(http->bytes);
    free(http);
}

static size_t receive(char *data, size_t unit, size_t count, void *context) {
    Http *http = context;
    size_t len = unit * count;
    if (!len) return 0;
    if (len > http->limit - http->len) {
        http->too_large = 1;
        return 0;
    }
    if (len > http->cap - http->len) {
        size_t cap = http->cap ? http->cap * 2 : 4096;
        if (cap < http->len + len) cap = http->len + len;
        if (cap > http->limit) cap = http->limit;
        unsigned char *bytes = realloc(http->bytes, cap);
        if (!bytes) return 0;
        http->bytes = bytes;
        http->cap = cap;
    }
    memcpy(http->bytes + http->len, data, len);
    http->len += len;
    return len;
}

int32_t spool_socket_timeout(int32_t fd, uint64_t millis) {
    struct timeval timeout = { (time_t)(millis / 1000), (suseconds_t)(millis % 1000 * 1000) };
    return setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof timeout) == 0 &&
           setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout) == 0;
}

static int send_all(int fd, const char *data, size_t len) {
    while (len) {
        ssize_t sent = send(fd, data, len, 0);
        if (sent < 0 && errno == EINTR) continue;
        if (sent <= 0) return 0;
        data += sent;
        len -= (size_t)sent;
    }
    return 1;
}

static const char *response_header(CURL *curl, const char *name) {
    struct curl_header *header;
    if (curl_easy_header(curl, name, 0, CURLH_HEADER, -1, &header) != CURLHE_OK ||
        header->amount != 1 || strpbrk(header->value, "\r\n")) return NULL;
    return header->value;
}

static int start_response(Http *http, int status, size_t first_chunk, int complete) {
    const char *type = http->limit == 0 && status == 200 ? "application/x-ndjson" : "application/json";
    const char *disposition = NULL;
    char size[48] = "";
    if (http->file && status == 200) {
        type = response_header(http->easy, "Content-Type");
        const char *length = response_header(http->easy, "Spool-Content-Length");
        if (!type || strlen(type) > 127 || !length || !*length) return 0;
        size_t total = 0;
        for (const char *p = length; *p; p++) {
            if (*p < '0' || *p > '9') return 0;
            total = total * 10 + (*p - '0');
            if (total > http->limit) return 0;
        }
        if (first_chunk > total || (complete && total != 0)) return 0;
        http->limit = total;
        disposition = response_header(http->easy, "Content-Disposition");
        if (disposition && strlen(disposition) > 1024) return 0;
        snprintf(size, sizeof size, "Content-Length: %zu\r\n", total);
    }
    char head[256];
    int len = snprintf(head, sizeof head, "HTTP/1.1 %d Spool\r\nConnection: close\r\nContent-Type: %s\r\n%s",
                       status, type, size);
    http->started = 1;
    return send_all(http->socket, head, (size_t)len) &&
           (!disposition || (send_all(http->socket, "Content-Disposition: ", 21) &&
                             send_all(http->socket, disposition, strlen(disposition)) &&
                             send_all(http->socket, "\r\n", 2))) &&
           (!http->reader[0] || (send_all(http->socket, http->reader, strlen(http->reader)) &&
                                send_all(http->socket, "\r\n", 2))) &&
           send_all(http->socket, "\r\n", 2);
}

static size_t forward(char *data, size_t unit, size_t count, void *context) {
    Http *http = context;
    size_t len = unit * count;
    if (!len) return 0;
    if (!http->started) {
        long status = 0;
        curl_easy_getinfo(http->easy, CURLINFO_RESPONSE_CODE, &status);
        if (!status || !start_response(http, (int)status, len, 0)) return 0;
    }
    if ((http->file || http->limit) && len > http->limit - http->len) return 0;
    if (!send_all(http->socket, data, len)) return 0;
    http->len += len;
    return len;
}

// Curl parses the URL with the same rules it uses to connect. Local OpenCode
// credentials can only go to a literal loopback address, with no proxy.
int32_t spool_http_url(const char *text, int32_t local) {
    CURLU *url = curl_url();
    char *scheme = NULL, *host = NULL;
    int32_t valid = 0;
    if (!url || curl_url_set(url, CURLUPART_URL, text, CURLU_DISALLOW_USER) ||
        curl_url_get(url, CURLUPART_SCHEME, &scheme, 0) ||
        curl_url_get(url, CURLUPART_HOST, &host, 0)) goto done;
    int loopback = !strcmp(host, "127.0.0.1") || !strcmp(host, "[::1]");
    valid = local ? loopback && !strcmp(scheme, "http")
                  : !strcmp(scheme, "https") || (loopback && !strcmp(scheme, "http"));
done:
    curl_free(scheme);
    curl_free(host);
    if (url) curl_url_cleanup(url);
    return valid;
}

int32_t spool_http_request(uint64_t handle, const char *url, const char *method,
                          const char *credential, const char *type, const char *reader, int32_t local,
                          const unsigned char *body, size_t length,
                          uint64_t timeout, uint64_t limit, int32_t output, int32_t file) {
    Http *http = (Http *)(uintptr_t)handle;
    CURL *curl = http->easy;
    http->len = 0;
    http->limit = limit;
    http->socket = output;
    http->started = 0;
    http->too_large = 0;
    http->file = file;
    http->reader = reader;
    curl_easy_reset(curl);
    curl_easy_setopt(curl, CURLOPT_URL, url);
    curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(curl, CURLOPT_CONNECTTIMEOUT_MS, 2500L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, (long)timeout);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(curl, CURLOPT_PROTOCOLS, (long)(CURLPROTO_HTTP | CURLPROTO_HTTPS));
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, output < 0 ? receive : forward);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, http);
    struct curl_slist *headers = NULL;
    // Disable Expect: 100-continue; the archive applies its own body limits.
    headers = curl_slist_append(NULL, "Expect:");
    if (!headers) return 0;
    if (type[0]) {
        struct curl_slist *next = curl_slist_append(headers, type);
        if (!next) goto fail;
        headers = next;
    }
    if (reader[0]) {
        struct curl_slist *next = curl_slist_append(headers, reader);
        if (!next) goto fail;
        headers = next;
    }
    if (local) {
        curl_easy_setopt(curl, CURLOPT_PROXY, "");
        if (credential[0]) {
            curl_easy_setopt(curl, CURLOPT_HTTPAUTH, (long)CURLAUTH_BASIC);
            curl_easy_setopt(curl, CURLOPT_USERNAME, "opencode");
            curl_easy_setopt(curl, CURLOPT_PASSWORD, credential);
        }
    } else {
        struct curl_slist *next = curl_slist_append(headers, credential);
        if (!next) goto fail;
        headers = next;
    }
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, headers);
    if (strcmp(method, "GET")) {
        curl_easy_setopt(curl, CURLOPT_POSTFIELDS, length ? (const char *)body : "");
        curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE_LARGE, (curl_off_t)length);
        curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, method);
    }
    const CURLcode result = curl_easy_perform(curl);
    long status = 0;
    if (result == CURLE_OK) curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status);
    if (http->too_large) {
        http->len = 0;
        status = 413;
    }
    if (output >= 0) {
        if (status && !http->started && !start_response(http, (int)status, 0, 1)) status = 0;
        if (http->started) status = 200; // The caller must not send a second HTTP response.
    }
    curl_slist_free_all(headers);
    return (int32_t)status;
fail:
    curl_slist_free_all(headers);
    return 0;
}

uint64_t spool_http_size(uint64_t handle) {
    return ((Http *)(uintptr_t)handle)->len;
}

void spool_http_read(uint64_t handle, unsigned char *out, size_t len) {
    Http *http = (Http *)(uintptr_t)handle;
    if (len && len <= http->len) memcpy(out, http->bytes, len);
    // Reuse buffers for interactive traffic, but don't pin a historical export.
    if (http->cap > 256 * 1024) {
        free(http->bytes);
        http->bytes = NULL;
        http->cap = 0;
    }
}

void spool_sha256(const unsigned char *data, size_t len, unsigned char *out, size_t cap) {
    if (cap == CC_SHA256_DIGEST_LENGTH && len <= UINT32_MAX) CC_SHA256(data, (CC_LONG)len, out);
}

// Held for the life of the process; do not unlink the lock file.
int32_t spool_lock(const char *path) {
    int fd = open(path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (fd < 0) return 0;
    if (flock(fd, LOCK_EX | LOCK_NB) == 0) return 1;
    close(fd);
    return 0;
}

typedef struct {
    CURLM *multi;
    CURL *easy;
    Http buffer;
    int paused;
} Events;

static size_t receive_event_bytes(char *data, size_t unit, size_t count, void *context) {
    Events *events = context;
    if (unit * count > events->buffer.limit - events->buffer.len) {
        events->paused = 1;
        return CURL_WRITEFUNC_PAUSE;
    }
    return receive(data, unit, count, &events->buffer);
}

void spool_events_close(uint64_t handle) {
    Events *events = (Events *)(uintptr_t)handle;
    if (events->multi && events->easy) curl_multi_remove_handle(events->multi, events->easy);
    if (events->multi) curl_multi_cleanup(events->multi);
    if (events->easy) curl_easy_cleanup(events->easy);
    free(events->buffer.bytes);
    free(events);
}

uint64_t spool_events_open(const char *url, const char *password) {
    Events *events = calloc(1, sizeof *events);
    if (!events) return 0;
    events->multi = curl_multi_init();
    events->easy = curl_easy_init();
    events->buffer.limit = 64 * 1024;
    CURL *easy = events->easy;
    if (!events->multi || !easy) goto fail;
    curl_easy_setopt(easy, CURLOPT_URL, url);
    curl_easy_setopt(easy, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(easy, CURLOPT_PROXY, "");
    curl_easy_setopt(easy, CURLOPT_CONNECTTIMEOUT_MS, 2500L);
    curl_easy_setopt(easy, CURLOPT_TCP_KEEPALIVE, 1L);
    curl_easy_setopt(easy, CURLOPT_TCP_KEEPIDLE, 30L);
    curl_easy_setopt(easy, CURLOPT_TCP_KEEPINTVL, 10L);
    curl_easy_setopt(easy, CURLOPT_WRITEFUNCTION, receive_event_bytes);
    curl_easy_setopt(easy, CURLOPT_WRITEDATA, events);
    if (password[0]) {
        curl_easy_setopt(easy, CURLOPT_HTTPAUTH, (long)CURLAUTH_BASIC);
        curl_easy_setopt(easy, CURLOPT_USERNAME, "opencode");
        curl_easy_setopt(easy, CURLOPT_PASSWORD, password);
    }
    if (curl_multi_add_handle(events->multi, easy) == CURLM_OK) return (uintptr_t)events;
fail:
    spool_events_close((uintptr_t)events);
    return 0;
}

int32_t spool_events_read(uint64_t handle, unsigned char *out, size_t cap) {
    Events *events = (Events *)(uintptr_t)handle;
    if (cap < events->buffer.limit) return -1;
    int running = 0;
    events->buffer.len = 0;
    if (events->paused) {
        events->paused = 0;
        if (curl_easy_pause(events->easy, CURLPAUSE_CONT) != CURLE_OK) return -1;
    }
    if (curl_multi_perform(events->multi, &running) != CURLM_OK) return -1;
    if (running && !events->buffer.len) {
        if (curl_multi_poll(events->multi, NULL, 0, 1000, NULL) != CURLM_OK ||
            curl_multi_perform(events->multi, &running) != CURLM_OK) return -1;
    }
    long status = 0;
    curl_easy_getinfo(events->easy, CURLINFO_RESPONSE_CODE, &status);
    if (status && status != 200) return -1;
    if (events->buffer.len) {
        memcpy(out, events->buffer.bytes, events->buffer.len);
        return (int32_t)events->buffer.len;
    }
    return running ? 0 : -1;
}

#include <libpq-fe.h>
#include <limits.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

uint64_t spool_archive_connect(const char *url, int32_t read_only) {
    // Statement timeouts apply on PostgreSQL, not to a lost network path.
    const char *keys[] = {"dbname", "application_name", "connect_timeout",
                          "keepalives_idle", "keepalives_interval", "keepalives_count", NULL};
    const char *values[] = {url, "spool_blood_export", "5", "10", "5", "3", NULL};
    PGconn *connection = PQconnectdbParams(keys, values, 1);
    if (connection == NULL) return 0;
    if (PQstatus(connection) == CONNECTION_OK && PQsetClientEncoding(connection, "UTF8") == 0) {
        PGresult *result = PQexec(connection, read_only
            ? "SET default_transaction_read_only = on; SET statement_timeout = '10s'; "
              "SET lock_timeout = '5s'; SET search_path = pg_catalog, public"
            : "SET statement_timeout = '10s'; SET lock_timeout = '5s'; SET search_path = pg_catalog, public");
        int ready = PQresultStatus(result) == PGRES_COMMAND_OK;
        PQclear(result);
        if (ready) return (uintptr_t)connection;
    }
    PQfinish(connection);
    return 0;
}

void spool_archive_disconnect(uint64_t connection) {
    PQfinish((PGconn *)(uintptr_t)connection);
}

int32_t spool_archive_reset_transaction(uint64_t handle) {
    PGconn *connection = (PGconn *)(uintptr_t)handle;
    if (PQstatus(connection) != CONNECTION_OK) return 0;
    PGTransactionStatusType status = PQtransactionStatus(connection);
    if (status == PQTRANS_IDLE) return 1;
    if (status != PQTRANS_INTRANS && status != PQTRANS_INERROR) return 0;
    PGresult *result = PQexec(connection, "ROLLBACK");
    int ready = PQresultStatus(result) == PGRES_COMMAND_OK;
    PQclear(result);
    return ready;
}

uint64_t spool_archive_query(uint64_t connection, const char *sql,
                             const uint64_t *addresses, size_t count) {
    if (count > 65535) return 0;
    const char **values = count == 0 ? NULL : malloc(count * sizeof(*values));
    if (count != 0 && values == NULL) return 0;
    for (size_t i = 0; i < count; i++) values[i] = (const char *)(uintptr_t)addresses[i];
    // The query casts scalar fields to text; bytea stays binary.
    PGresult *result = PQexecParams((PGconn *)(uintptr_t)connection, sql, (int)count, NULL,
                                  values, NULL, NULL, 1);
    free(values);
    ExecStatusType status = PQresultStatus(result);
    if (status == PGRES_TUPLES_OK || status == PGRES_COMMAND_OK) return (uintptr_t)result;
    const char *state = PQresultErrorField(result, PG_DIAG_SQLSTATE);
    const char *constraint = PQresultErrorField(result, PG_DIAG_CONSTRAINT_NAME);
    if (state != NULL && constraint != NULL && strcmp(state, "23505") == 0 &&
        strcmp(constraint, "sources_alias_key") == 0) {
        PQclear(result);
        return 1;
    }
    if (state != NULL) fprintf(stderr, "{\"event\":\"database_error\",\"sqlstate\":\"%s\"}\n", state);
    PQclear(result);
    return 0;
}

uint64_t spool_archive_insert_attachments(uint64_t connection, const char *sql,
                                          const char *artifact, const char *manifest,
                                          const unsigned char *bytes, size_t length) {
    if (length > INT_MAX) return 0;
    const char *values[] = {artifact, manifest, length ? (const char *)bytes : ""};
    const int lengths[] = {0, 0, (int)length};
    const int formats[] = {0, 0, 1};
    PGresult *result = PQexecParams((PGconn *)(uintptr_t)connection, sql, 3, NULL,
                                  values, lengths, formats, 1);
    if (PQresultStatus(result) == PGRES_TUPLES_OK) return (uintptr_t)result;
    const char *state = PQresultErrorField(result, PG_DIAG_SQLSTATE);
    if (state != NULL) fprintf(stderr, "{\"event\":\"database_error\",\"sqlstate\":\"%s\"}\n", state);
    PQclear(result);
    return 0;
}

int32_t spool_archive_script(uint64_t connection, const char *sql) {
    PGresult *result = PQexec((PGconn *)(uintptr_t)connection, sql);
    ExecStatusType status = PQresultStatus(result);
    const char *state = PQresultErrorField(result, PG_DIAG_SQLSTATE);
    if (state != NULL) fprintf(stderr, "{\"event\":\"database_error\",\"sqlstate\":\"%s\"}\n", state);
    PQclear(result);
    return status == PGRES_COMMAND_OK || status == PGRES_TUPLES_OK;
}

void spool_archive_clear(uint64_t result) {
    PQclear((PGresult *)(uintptr_t)result);
}

int32_t spool_archive_rows(uint64_t result) {
    return PQntuples((PGresult *)(uintptr_t)result);
}

int32_t spool_archive_cell_size(uint64_t result, int32_t row, int32_t column) {
    PGresult *rows = (PGresult *)(uintptr_t)result;
    return PQgetisnull(rows, row, column) ? -1 : PQgetlength(rows, row, column);
}

void spool_archive_cell_copy(uint64_t result, int32_t row, int32_t column,
                             unsigned char *output, size_t size) {
    PGresult *rows = (PGresult *)(uintptr_t)result;
    if (size != 0 && size == (size_t)PQgetlength(rows, row, column))
        memcpy(output, PQgetvalue(rows, row, column), size);
}

uint64_t spool_archive_digest_open(void) {
    EVP_MD_CTX *digest = EVP_MD_CTX_new();
    if (digest != NULL && EVP_DigestInit_ex(digest, EVP_sha256(), NULL) == 1)
        return (uintptr_t)digest;
    EVP_MD_CTX_free(digest);
    return 0;
}

int32_t spool_archive_digest_update(uint64_t digest, const unsigned char *bytes, size_t size) {
    return EVP_DigestUpdate((EVP_MD_CTX *)(uintptr_t)digest, bytes, size);
}

int32_t spool_archive_digest_finish(uint64_t digest, unsigned char *output, size_t size) {
    if (size != 32) return 0;
    return EVP_DigestFinal_ex((EVP_MD_CTX *)(uintptr_t)digest, output, NULL);
}

void spool_archive_digest_close(uint64_t digest) {
    EVP_MD_CTX_free((EVP_MD_CTX *)(uintptr_t)digest);
}

int32_t spool_archive_sha256(const unsigned char *bytes, size_t size,
                             unsigned char *output, size_t capacity) {
    if (capacity != 32) return 0;
    return EVP_Digest(bytes, size, output, NULL, EVP_sha256(), NULL);
}

int32_t spool_archive_sha384(const unsigned char *bytes, size_t size,
                             unsigned char *output, size_t capacity) {
    if (capacity != 48) return 0;
    return EVP_Digest(bytes, size, output, NULL, EVP_sha384(), NULL);
}

int32_t spool_archive_secret_matches(const unsigned char *secret, size_t size,
                                     const unsigned char *expected, size_t length) {
    unsigned char digest[32];
    if (size != 32 || length != sizeof digest) return 0;
    int matches = EVP_Digest(secret, size, digest, NULL, EVP_sha256(), NULL) == 1
        && CRYPTO_memcmp(digest, expected, sizeof digest) == 0;
    OPENSSL_cleanse(digest, sizeof digest);
    return matches;
}

int32_t spool_archive_share_matches(const unsigned char *secret, size_t secret_len,
                                    const unsigned char *message, size_t message_len,
                                    const unsigned char *proof, size_t proof_len) {
    unsigned char digest[32];
    size_t actual = 0;
    if (secret_len != 16 || message_len != 40 || proof_len != sizeof digest) return 0;
    return EVP_Q_mac(NULL, "HMAC", NULL, "SHA256", NULL, secret, secret_len, message,
                     message_len, digest, sizeof digest, &actual) != NULL
        && actual == sizeof digest && CRYPTO_memcmp(digest, proof, sizeof digest) == 0;
}

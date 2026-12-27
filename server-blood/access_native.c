#include <curl/curl.h>
#include <openssl/bn.h>
#include <openssl/core_names.h>
#include <openssl/evp.h>
#include <openssl/param_build.h>
#include <openssl/rsa.h>
#include <stdint.h>
#include <string.h>

struct response {
    unsigned char *bytes;
    size_t length;
    size_t capacity;
};

static size_t receive_keys(char *bytes, size_t size, size_t count, void *context) {
    struct response *response = context;
    if (size == 0 || count == 0) return 0;
    if (count > (response->capacity - response->length) / size) return 0;
    size_t length = size * count;
    memcpy(response->bytes + response->length, bytes, length);
    response->length += length;
    return length;
}

int32_t spool_archive_curl_start(void) {
    return curl_global_init(CURL_GLOBAL_DEFAULT) == CURLE_OK;
}

void spool_archive_curl_stop(void) {
    curl_global_cleanup();
}

int32_t spool_archive_fetch_keys(const char *url, unsigned char *output, size_t capacity) {
    CURL *curl = curl_easy_init();
    if (curl == NULL) return -1;
    struct response response = {.bytes = output, .capacity = capacity};
    long status = 0;
    int32_t result = -1;
    if (curl_easy_setopt(curl, CURLOPT_URL, url) != CURLE_OK ||
        curl_easy_setopt(curl, CURLOPT_PROTOCOLS_STR, "https,http") != CURLE_OK ||
        curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 0L) != CURLE_OK ||
        curl_easy_setopt(curl, CURLOPT_NOSIGNAL, 1L) != CURLE_OK ||
        curl_easy_setopt(curl, CURLOPT_TIMEOUT_MS, 5000L) != CURLE_OK ||
        curl_easy_setopt(curl, CURLOPT_SSL_VERIFYPEER, 1L) != CURLE_OK ||
        curl_easy_setopt(curl, CURLOPT_SSL_VERIFYHOST, 2L) != CURLE_OK ||
        curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, receive_keys) != CURLE_OK ||
        curl_easy_setopt(curl, CURLOPT_WRITEDATA, &response) != CURLE_OK) goto done;
    if (curl_easy_perform(curl) == CURLE_OK &&
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &status) == CURLE_OK &&
        status >= 200 && status < 300)
        result = (int32_t)response.length;
done:
    curl_easy_cleanup(curl);
    return result;
}

int32_t spool_archive_verify_rs256(const unsigned char *modulus, size_t modulus_len,
                                  const unsigned char *exponent, size_t exponent_len,
                                  const unsigned char *message, size_t message_len,
                                  const unsigned char *signature, size_t signature_len) {
    if (modulus_len < 256 || modulus_len > 1024 || exponent_len == 0 || exponent_len > 8)
        return 0;
    BIGNUM *n = BN_bin2bn(modulus, (int)modulus_len, NULL);
    BIGNUM *e = BN_bin2bn(exponent, (int)exponent_len, NULL);
    OSSL_PARAM_BLD *builder = OSSL_PARAM_BLD_new();
    OSSL_PARAM *params = NULL;
    EVP_PKEY_CTX *import = EVP_PKEY_CTX_new_from_name(NULL, "RSA", NULL);
    EVP_PKEY *key = NULL;
    EVP_MD_CTX *verify = EVP_MD_CTX_new();
    EVP_PKEY_CTX *padding = NULL;
    int32_t valid = 0;
    if (n == NULL || e == NULL || builder == NULL || import == NULL || verify == NULL ||
        BN_num_bits(n) < 2048 ||
        OSSL_PARAM_BLD_push_BN(builder, OSSL_PKEY_PARAM_RSA_N, n) != 1 ||
        OSSL_PARAM_BLD_push_BN(builder, OSSL_PKEY_PARAM_RSA_E, e) != 1) goto done;
    params = OSSL_PARAM_BLD_to_param(builder);
    if (params != NULL && EVP_PKEY_fromdata_init(import) == 1 &&
        EVP_PKEY_fromdata(import, &key, EVP_PKEY_PUBLIC_KEY, params) == 1 &&
        EVP_DigestVerifyInit(verify, &padding, EVP_sha256(), NULL, key) == 1 &&
        EVP_PKEY_CTX_set_rsa_padding(padding, RSA_PKCS1_PADDING) == 1)
        valid = EVP_DigestVerify(verify, signature, signature_len, message, message_len) == 1;
done:
    EVP_MD_CTX_free(verify);
    EVP_PKEY_free(key);
    EVP_PKEY_CTX_free(import);
    OSSL_PARAM_free(params);
    OSSL_PARAM_BLD_free(builder);
    BN_free(e);
    BN_free(n);
    return valid;
}

#ifndef HTTP_POSIX_H
#define HTTP_POSIX_H

#include <netdb.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <netinet/in.h>
#include <netinet/tcp.h>

#if !defined(HTTP_NO_TLS)
# include <mbedtls/ctr_drbg.h>
# include <mbedtls/entropy.h>
# include <mbedtls/error.h>
# include <mbedtls/net_sockets.h>
# include <mbedtls/ssl.h>
# include <mbedtls/x509_crt.h>
#endif

typedef struct HTTP_URL HTTP_URL;
struct HTTP_URL
{
  B32 is_https;
  String8 host;
  String8 port;
  String8 path;
};

typedef struct HTTP_PosixState HTTP_PosixState;
struct HTTP_PosixState
{
  B32 initialized;
#if !defined(HTTP_NO_TLS)
  B32 tls_ready;
  mbedtls_entropy_context entropy;
  mbedtls_ctr_drbg_context ctr_drbg;
  mbedtls_ssl_config ssl_conf;
  mbedtls_x509_crt cacert;
#endif
};

global HTTP_PosixState http_posix_state = {0};

#endif // HTTP_POSIX_H

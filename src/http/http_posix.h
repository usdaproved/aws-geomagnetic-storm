#ifndef HTTP_POSIX_H
#define HTTP_POSIX_H

#include <netdb.h>
#include <poll.h>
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

#define HTTP_CONN_POOL_CAP 4

typedef struct HTTP_URL HTTP_URL;
struct HTTP_URL
{
  B32 is_https;
  String8 host;
  String8 port;
  String8 path;
};

typedef struct HTTP_Conn HTTP_Conn;
struct HTTP_Conn
{
  int fd;
  B32 is_https;
#if !defined(HTTP_NO_TLS)
  B32 ssl_initialized;
  mbedtls_ssl_context ssl;
#endif
};

typedef struct HTTP_PooledConn HTTP_PooledConn;
struct HTTP_PooledConn
{
  B32 occupied;
  B32 is_https;
  U64 last_used_tick;
  char host[256];
  U64 host_len;
  char port[16];
  U64 port_len;
  HTTP_Conn conn;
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
  U64 pool_tick;
  HTTP_PooledConn pool[HTTP_CONN_POOL_CAP];
};

global HTTP_PosixState http_posix_state = {0};

#endif // HTTP_POSIX_H

////////////////////////////////
//~ URL & Method Helpers

internal const char *
http_method_cstr(HTTP_Method method)
{
  switch(method)
  {
    default:
    case HTTP_Method_Get:     return "GET";
    case HTTP_Method_Head:    return "HEAD";
    case HTTP_Method_Post:    return "POST";
    case HTTP_Method_Put:     return "PUT";
    case HTTP_Method_Delete:  return "DELETE";
    case HTTP_Method_Options: return "OPTIONS";
    case HTTP_Method_Patch:   return "PATCH";
  }
}

internal B32
http_parse_url(String8 url, HTTP_URL *out)
{
  MemoryZeroStruct(out);
  String8 rest = url;
  if(str8_match(rest, str8_lit("https://"), StringMatchFlag_RightSideSloppy | StringMatchFlag_CaseInsensitive))
  {
    out->is_https = 1;
    rest = str8_skip(rest, 8);
  }
  else if(str8_match(rest, str8_lit("http://"), StringMatchFlag_RightSideSloppy | StringMatchFlag_CaseInsensitive))
  {
    out->is_https = 0;
    rest = str8_skip(rest, 7);
  }
  else
  {
    return 0;
  }

  U64 slash_pos = str8_find_needle(rest, 0, str8_lit("/"), 0);
  String8 authority = str8_prefix(rest, slash_pos);
  out->path = (slash_pos < rest.size) ? str8_skip(rest, slash_pos) : str8_lit("/");

  // Handle IPv6 literal [::1]:port or standard host:port
  if(authority.size > 0 && authority.str[0] == '[')
  {
    U64 close_bracket = str8_find_needle(authority, 1, str8_lit("]"), 0);
    if(close_bracket >= authority.size) { return 0; }
    out->host = str8_substr(authority, r1u64(1, close_bracket));
    if(close_bracket + 1 < authority.size && authority.str[close_bracket + 1] == ':')
    {
      out->port = str8_skip(authority, close_bracket + 2);
    }
  }
  else
  {
    U64 colon_pos = str8_find_needle(authority, 0, str8_lit(":"), 0);
    out->host = str8_prefix(authority, colon_pos);
    if(colon_pos < authority.size)
    {
      out->port = str8_skip(authority, colon_pos + 1);
    }
  }

  if(out->port.size == 0)
  {
    out->port = out->is_https ? str8_lit("443") : str8_lit("80");
  }
  return out->host.size > 0;
}

////////////////////////////////
//~ Connection Abstraction (Plain TCP or mbedTLS over TCP)

internal void
http_conn_set_timeout(int fd, U64 timeout_ms)
{
  struct timeval tv;
  tv.tv_sec  = (time_t)(timeout_ms / 1000);
  tv.tv_usec = (suseconds_t)((timeout_ms % 1000) * 1000);
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
}

internal int
http_tcp_connect(String8 host, String8 port, U64 timeout_ms, Arena *scratch_arena)
{
  String8 host_cstr = push_str8_copy(scratch_arena, host);
  String8 port_cstr = push_str8_copy(scratch_arena, port);

  struct addrinfo hints = {0};
  hints.ai_family   = AF_UNSPEC;
  hints.ai_socktype = SOCK_STREAM;

  struct addrinfo *res = 0;
  if(getaddrinfo((const char *)host_cstr.str, (const char *)port_cstr.str, &hints, &res) != 0)
  {
    return -1;
  }

  int fd = -1;
  for(struct addrinfo *ai = res; ai != 0; ai = ai->ai_next)
  {
    fd = socket(ai->ai_family, ai->ai_socktype, ai->ai_protocol);
    if(fd < 0) { continue; }

    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    http_conn_set_timeout(fd, timeout_ms);

    if(connect(fd, ai->ai_addr, ai->ai_addrlen) == 0)
    {
      break;
    }
    close(fd);
    fd = -1;
  }

  freeaddrinfo(res);
  return fd;
}

#if !defined(HTTP_NO_TLS)
internal int
http_mbedtls_send_cb(void *ctx, const unsigned char *buf, size_t len)
{
  int fd = *(int *)ctx;
  ssize_t n = send(fd, buf, len, MSG_NOSIGNAL);
  if(n < 0)
  {
    if(errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)
    {
      return MBEDTLS_ERR_SSL_WANT_WRITE;
    }
    return MBEDTLS_ERR_NET_SEND_FAILED;
  }
  return (int)n;
}

internal int
http_mbedtls_recv_cb(void *ctx, unsigned char *buf, size_t len)
{
  int fd = *(int *)ctx;
  ssize_t n = recv(fd, buf, len, 0);
  if(n < 0)
  {
    if(errno == EINTR)
    {
      return MBEDTLS_ERR_SSL_WANT_READ;
    }
    if(errno == EAGAIN || errno == EWOULDBLOCK)
    {
      return MBEDTLS_ERR_SSL_TIMEOUT;
    }
    return MBEDTLS_ERR_NET_RECV_FAILED;
  }
  return (int)n;
}
#endif

internal B32
http_conn_write_all(HTTP_Conn *conn, const U8 *data, U64 size)
{
  U64 sent = 0;
  while(sent < size)
  {
#if !defined(HTTP_NO_TLS)
    if(conn->is_https)
    {
      int n = mbedtls_ssl_write(&conn->ssl, data + sent, (size_t)(size - sent));
      if(n == MBEDTLS_ERR_SSL_WANT_READ || n == MBEDTLS_ERR_SSL_WANT_WRITE)
      {
        continue;
      }
      if(n <= 0) { return 0; }
      sent += (U64)n;
      continue;
    }
#endif
    ssize_t n = send(conn->fd, data + sent, (size_t)(size - sent), MSG_NOSIGNAL);
    if(n < 0)
    {
      if(errno == EINTR) { continue; }
      return 0;
    }
    if(n == 0) { return 0; }
    sent += (U64)n;
  }
  return 1;
}

internal S64
http_conn_read(HTTP_Conn *conn, U8 *buf, U64 cap)
{
  for(;;)
  {
#if !defined(HTTP_NO_TLS)
    if(conn->is_https)
    {
      int n = mbedtls_ssl_read(&conn->ssl, buf, (size_t)cap);
      if(n == MBEDTLS_ERR_SSL_WANT_READ || n == MBEDTLS_ERR_SSL_WANT_WRITE)
      {
        continue;
      }
      if(n == MBEDTLS_ERR_SSL_PEER_CLOSE_NOTIFY)
      {
        return 0;
      }
      return (S64)n;
    }
#endif
    ssize_t n = recv(conn->fd, buf, (size_t)cap, 0);
    if(n < 0 && errno == EINTR)
    {
      continue;
    }
    return (S64)n;
  }
}

internal void
http_conn_close(HTTP_Conn *conn)
{
#if !defined(HTTP_NO_TLS)
  if(conn->is_https && conn->ssl_initialized)
  {
    if(conn->fd >= 0)
    {
      mbedtls_ssl_close_notify(&conn->ssl);
    }
    mbedtls_ssl_free(&conn->ssl);
    conn->ssl_initialized = 0;
  }
#endif
  if(conn->fd >= 0)
  {
    close(conn->fd);
    conn->fd = -1;
  }
}

internal B32
http_conn_is_stale(HTTP_Conn *conn)
{
  if(conn->fd < 0) { return 1; }
#if !defined(HTTP_NO_TLS)
  if(conn->is_https && conn->ssl_initialized && mbedtls_ssl_get_bytes_avail(&conn->ssl) > 0)
  {
    return 1;
  }
#endif
  struct pollfd pfd = {0};
  pfd.fd = conn->fd;
  pfd.events = POLLIN | POLLHUP | POLLERR;
  int prc = poll(&pfd, 1, 0);
  if(prc != 0)
  {
    // Any readable byte (EOF/FIN/TLS close_notify) or error on an idle socket means it is stale
    return 1;
  }
  return 0;
}

internal void
http_pool_discard(HTTP_PooledConn *slot)
{
  if(slot != 0 && slot->occupied)
  {
    http_conn_close(&slot->conn);
    MemoryZeroStruct(slot);
    slot->conn.fd = -1;
  }
}

internal void
http_pool_close_all(void)
{
  for(U64 i = 0; i < HTTP_CONN_POOL_CAP; i += 1)
  {
    http_pool_discard(&http_posix_state.pool[i]);
  }
}

internal HTTP_PooledConn *
http_pool_acquire(Arena *err_arena,
                  Arena *scratch_arena,
                  B32 is_https,
                  String8 host,
                  String8 port,
                  U64 timeout_ms,
                  B32 *reused_out,
                  String8 *err_out)
{
  *reused_out = 0;

  // 1. Look for a healthy pooled connection matching (is_https, host, port)
  for(U64 i = 0; i < HTTP_CONN_POOL_CAP; i += 1)
  {
    HTTP_PooledConn *slot = &http_posix_state.pool[i];
    if(slot->occupied && slot->is_https == is_https &&
       slot->host_len == host.size && slot->port_len == port.size &&
       MemoryMatch(slot->host, host.str, host.size) &&
       MemoryMatch(slot->port, port.str, port.size))
    {
      if(http_conn_is_stale(&slot->conn))
      {
        http_pool_discard(slot);
        continue;
      }
      http_conn_set_timeout(slot->conn.fd, timeout_ms);
      slot->last_used_tick = ++http_posix_state.pool_tick;
      *reused_out = 1;
      return slot;
    }
  }

  // 2. Pick a free slot or evict least-recently-used slot
  U64 target_idx = 0;
  B32 found_free = 0;
  U64 oldest_tick = max_U64;
  for(U64 i = 0; i < HTTP_CONN_POOL_CAP; i += 1)
  {
    if(!http_posix_state.pool[i].occupied)
    {
      target_idx = i;
      found_free = 1;
      break;
    }
    if(http_posix_state.pool[i].last_used_tick < oldest_tick)
    {
      oldest_tick = http_posix_state.pool[i].last_used_tick;
      target_idx = i;
    }
  }

  HTTP_PooledConn *slot = &http_posix_state.pool[target_idx];
  if(!found_free && slot->occupied)
  {
    http_pool_discard(slot);
  }
  MemoryZeroStruct(slot);
  slot->conn.fd = -1;

  // 3. Dial TCP (+ TLS handshake if HTTPS)
  slot->conn.fd = http_tcp_connect(host, port, timeout_ms, scratch_arena);
  slot->conn.is_https = is_https;
  if(slot->conn.fd < 0)
  {
    *err_out = push_str8f(err_arena, "failed to connect to %.*s:%.*s",
                          str8_varg(host), str8_varg(port));
    return 0;
  }

  if(is_https)
  {
#if defined(HTTP_NO_TLS)
    http_conn_close(&slot->conn);
    *err_out = str8_lit("HTTPS requested but binary was built with HTTP_NO_TLS");
    return 0;
#else
    if(!http_posix_state.tls_ready)
    {
      http_conn_close(&slot->conn);
      *err_out = str8_lit("TLS subsystem failed to initialize");
      return 0;
    }
    mbedtls_ssl_init(&slot->conn.ssl);
    slot->conn.ssl_initialized = 1;
    int rc = mbedtls_ssl_setup(&slot->conn.ssl, &http_posix_state.ssl_conf);
    if(rc == 0)
    {
      String8 host_cstr = push_str8_copy(scratch_arena, host);
      rc = mbedtls_ssl_set_hostname(&slot->conn.ssl, (const char *)host_cstr.str);
    }
    if(rc == 0)
    {
      mbedtls_ssl_set_bio(&slot->conn.ssl, &slot->conn.fd, http_mbedtls_send_cb, http_mbedtls_recv_cb, 0);
      while((rc = mbedtls_ssl_handshake(&slot->conn.ssl)) != 0)
      {
        if(rc != MBEDTLS_ERR_SSL_WANT_READ && rc != MBEDTLS_ERR_SSL_WANT_WRITE)
        {
          break;
        }
      }
    }
    if(rc != 0)
    {
      char errbuf[256] = {0};
      mbedtls_strerror(rc, errbuf, sizeof(errbuf));
      http_conn_close(&slot->conn);
      *err_out = push_str8f(err_arena, "TLS handshake failed: %s (rc=-0x%04x)", errbuf, (unsigned int)(-rc));
      return 0;
    }
#endif
  }

  slot->occupied = 1;
  slot->is_https = is_https;
  slot->last_used_tick = ++http_posix_state.pool_tick;
  if(host.size < sizeof(slot->host) && port.size < sizeof(slot->port))
  {
    MemoryCopy(slot->host, host.str, host.size);
    slot->host[host.size] = 0;
    slot->host_len = host.size;
    MemoryCopy(slot->port, port.str, port.size);
    slot->port[port.size] = 0;
    slot->port_len = port.size;
  }
  return slot;
}

////////////////////////////////
//~ Buffered HTTP/1.1 Reader

typedef struct HTTP_Reader HTTP_Reader;
struct HTTP_Reader
{
  HTTP_Conn *conn;
  U8 buf[16384];
  U64 pos;
  U64 len;
  B32 eof;
  B32 err;
};

internal B32
http_reader_fill(HTTP_Reader *r)
{
  if(r->pos < r->len) { return 1; }
  if(r->eof || r->err) { return 0; }
  S64 n = http_conn_read(r->conn, r->buf, sizeof(r->buf));
  if(n < 0)
  {
    r->err = 1;
    return 0;
  }
  if(n == 0)
  {
    r->eof = 1;
    return 0;
  }
  r->pos = 0;
  r->len = (U64)n;
  return 1;
}

internal B32
http_reader_read_line(Arena *arena, HTTP_Reader *r, String8 *line_out)
{
  String8List chunks = {0};
  for(;;)
  {
    if(!http_reader_fill(r))
    {
      if(chunks.node_count == 0) { return 0; }
      break;
    }
    U64 start = r->pos;
    B32 found = 0;
    while(r->pos < r->len)
    {
      U8 c = r->buf[r->pos++];
      if(c == '\n')
      {
        found = 1;
        break;
      }
    }
    String8 seg = push_str8_copy(arena, str8(r->buf + start, r->pos - start));
    str8_list_push(arena, &chunks, seg);
    if(found) { break; }
  }
  String8 line = str8_list_join(arena, &chunks, 0);
  while(line.size > 0 && (line.str[line.size - 1] == '\n' || line.str[line.size - 1] == '\r'))
  {
    line.size -= 1;
  }
  *line_out = line;
  return 1;
}

internal B32
http_reader_read_exact(Arena *arena, HTTP_Reader *r, U64 count, String8 *out)
{
  U8 *dst = push_array_no_zero(arena, U8, count + 1);
  U64 got = 0;
  while(got < count)
  {
    if(!http_reader_fill(r)) { return 0; }
    U64 avail = r->len - r->pos;
    U64 take = Min(avail, count - got);
    MemoryCopy(dst + got, r->buf + r->pos, take);
    r->pos += take;
    got += take;
  }
  dst[count] = 0;
  *out = str8(dst, count);
  return 1;
}

internal String8
http_reader_read_until_eof(Arena *arena, HTTP_Reader *r)
{
  String8List chunks = {0};
  while(http_reader_fill(r))
  {
    String8 seg = push_str8_copy(arena, str8(r->buf + r->pos, r->len - r->pos));
    str8_list_push(arena, &chunks, seg);
    r->pos = r->len;
  }
  return str8_list_join(arena, &chunks, 0);
}

internal B32
http_reader_read_chunked(Arena *arena, HTTP_Reader *r, String8 *out)
{
  Temp scratch = scratch_begin(&arena, 1);
  String8List chunks = {0};
  B32 ok = 1;
  for(;;)
  {
    String8 size_line = str8_zero();
    if(!http_reader_read_line(scratch.arena, r, &size_line))
    {
      ok = 0;
      break;
    }
    // Strip optional chunk extensions (;...)
    U64 semi = str8_find_needle(size_line, 0, str8_lit(";"), 0);
    String8 hex_str = str8_skip_chop_whitespace(str8_prefix(size_line, semi));
    U64 chunk_size = u64_from_str8(hex_str, 16);
    if(chunk_size == 0)
    {
      // Consume trailer headers until empty line
      for(;;)
      {
        String8 trailer = str8_zero();
        if(!http_reader_read_line(scratch.arena, r, &trailer) || trailer.size == 0)
        {
          break;
        }
      }
      break;
    }
    String8 data = str8_zero();
    if(!http_reader_read_exact(scratch.arena, r, chunk_size, &data))
    {
      ok = 0;
      break;
    }
    str8_list_push(scratch.arena, &chunks, data);
    // Consume trailing CRLF after chunk data
    String8 crlf = str8_zero();
    if(!http_reader_read_line(scratch.arena, r, &crlf))
    {
      ok = 0;
      break;
    }
  }
  if(ok)
  {
    *out = str8_list_join(arena, &chunks, 0);
  }
  scratch_end(scratch);
  return ok;
}

////////////////////////////////
//~ CA Bundle Discovery (Amazon Linux 2023 + Ubuntu/Debian + Alpine)

#if !defined(HTTP_NO_TLS)
internal const char *
http_detect_ca_bundle(void)
{
  const char *env_cert = getenv("SSL_CERT_FILE");
  if(env_cert != 0 && env_cert[0] != 0 && access(env_cert, R_OK) == 0)
  {
    return env_cert;
  }

  local_persist const char *candidates[] =
  {
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  };
  for EachElement(idx, candidates)
  {
    if(access(candidates[idx], R_OK) == 0)
    {
      return candidates[idx];
    }
  }
  return 0;
}
#endif

////////////////////////////////
//~ Backend Layer Calls

internal void
http_init(void)
{
  if(http_posix_state.initialized) { return; }
  signal(SIGPIPE, SIG_IGN);

#if !defined(HTTP_NO_TLS)
  mbedtls_entropy_init(&http_posix_state.entropy);
  mbedtls_ctr_drbg_init(&http_posix_state.ctr_drbg);
  mbedtls_ssl_config_init(&http_posix_state.ssl_conf);
  mbedtls_x509_crt_init(&http_posix_state.cacert);

  const char *pers = "aws-geomagnetic-storm-http";
  int rc = mbedtls_ctr_drbg_seed(&http_posix_state.ctr_drbg,
                                 mbedtls_entropy_func,
                                 &http_posix_state.entropy,
                                 (const unsigned char *)pers,
                                 strlen(pers));
  if(rc == 0)
  {
    rc = mbedtls_ssl_config_defaults(&http_posix_state.ssl_conf,
                                     MBEDTLS_SSL_IS_CLIENT,
                                     MBEDTLS_SSL_TRANSPORT_STREAM,
                                     MBEDTLS_SSL_PRESET_DEFAULT);
  }
  if(rc == 0)
  {
    const char *ca_path = http_detect_ca_bundle();
    if(ca_path != 0)
    {
      if(mbedtls_x509_crt_parse_file(&http_posix_state.cacert, ca_path) >= 0)
      {
        mbedtls_ssl_conf_ca_chain(&http_posix_state.ssl_conf, &http_posix_state.cacert, 0);
        mbedtls_ssl_conf_authmode(&http_posix_state.ssl_conf, MBEDTLS_SSL_VERIFY_REQUIRED);
      }
      else
      {
        fprintf(stderr, "[http] warning: failed to parse CA bundle %s\n", ca_path);
        mbedtls_ssl_conf_authmode(&http_posix_state.ssl_conf, MBEDTLS_SSL_VERIFY_REQUIRED);
      }
    }
    else
    {
      fprintf(stderr, "[http] warning: no system CA bundle found\n");
      mbedtls_ssl_conf_authmode(&http_posix_state.ssl_conf, MBEDTLS_SSL_VERIFY_REQUIRED);
    }
    mbedtls_ssl_conf_rng(&http_posix_state.ssl_conf, mbedtls_ctr_drbg_random, &http_posix_state.ctr_drbg);
    http_posix_state.tls_ready = 1;
  }
#endif

  http_posix_state.initialized = 1;
}

internal void
http_shutdown(void)
{
  if(!http_posix_state.initialized) { return; }
  http_pool_close_all();
#if !defined(HTTP_NO_TLS)
  mbedtls_x509_crt_free(&http_posix_state.cacert);
  mbedtls_ssl_config_free(&http_posix_state.ssl_conf);
  mbedtls_ctr_drbg_free(&http_posix_state.ctr_drbg);
  mbedtls_entropy_free(&http_posix_state.entropy);
  http_posix_state.tls_ready = 0;
#endif
  http_posix_state.initialized = 0;
}

internal HTTP_Response
http_request_once(Arena *arena, HTTP_RequestParams *params)
{
  HTTP_Response resp = {0};
  if(!http_posix_state.initialized)
  {
    http_init();
  }

  Temp scratch = scratch_begin(&arena, 1);

  HTTP_URL url = {0};
  if(!http_parse_url(params->url, &url))
  {
    resp.error = push_str8f(arena, "invalid URL: %.*s", str8_varg(params->url));
    scratch_end(scratch);
    return resp;
  }

  // Format HTTP/1.1 request once (reused if a stale pooled socket triggers a 1x retry)
  String8List req_parts = {0};
  const char *method_str = http_method_cstr(params->method);
  str8_list_pushf(scratch.arena, &req_parts, "%s %.*s HTTP/1.1\r\n", method_str, str8_varg(url.path));

  B32 is_default_port = (!url.is_https && str8_match(url.port, str8_lit("80"), 0)) ||
                        ( url.is_https && str8_match(url.port, str8_lit("443"), 0));
  if(is_default_port)
  {
    str8_list_pushf(scratch.arena, &req_parts, "Host: %.*s\r\n", str8_varg(url.host));
  }
  else
  {
    str8_list_pushf(scratch.arena, &req_parts, "Host: %.*s:%.*s\r\n",
                    str8_varg(url.host), str8_varg(url.port));
  }
  str8_list_push(scratch.arena, &req_parts, str8_lit("Connection: keep-alive\r\n"));

  if(params->user_agent.size > 0)
  {
    str8_list_pushf(scratch.arena, &req_parts, "User-Agent: %.*s\r\n", str8_varg(params->user_agent));
  }
  if(params->content_type.size > 0)
  {
    str8_list_pushf(scratch.arena, &req_parts, "Content-Type: %.*s\r\n", str8_varg(params->content_type));
  }
  if(params->body.size > 0 || params->method == HTTP_Method_Post || params->method == HTTP_Method_Put)
  {
    str8_list_pushf(scratch.arena, &req_parts, "Content-Length: %llu\r\n", (unsigned long long)params->body.size);
  }
  for(HTTP_Header *h = params->headers.first; h != 0; h = h->next)
  {
    str8_list_pushf(scratch.arena, &req_parts, "%.*s: %.*s\r\n",
                    str8_varg(h->name), str8_varg(h->value));
  }
  str8_list_push(scratch.arena, &req_parts, str8_lit("\r\n"));
  String8 req_head = str8_list_join(scratch.arena, &req_parts, 0);

  for(U32 attempt = 0; attempt < 2; attempt += 1)
  {
    MemoryZeroStruct(&resp);
    B32 reused = 0;
    String8 dial_err = str8_zero();
    HTTP_PooledConn *slot = http_pool_acquire(arena, scratch.arena,
                                              url.is_https, url.host, url.port,
                                              params->timeout_ms, &reused, &dial_err);
    if(slot == 0)
    {
      resp.error = dial_err;
      break;
    }

    if(!http_conn_write_all(&slot->conn, req_head.str, req_head.size) ||
       (params->body.size > 0 && !http_conn_write_all(&slot->conn, params->body.str, params->body.size)))
    {
      http_pool_discard(slot);
      if(reused && attempt == 0)
      {
        continue;
      }
      resp.error = str8_lit("failed to write HTTP request");
      break;
    }

    // Read status line + headers (skipping any 1xx interim responses)
    HTTP_Reader reader = { .conn = &slot->conn };
    B32 retry_stale = 0;
    B32 got_first_status = 0;
    for(;;)
    {
      String8 status_line = str8_zero();
      if(!http_reader_read_line(scratch.arena, &reader, &status_line))
      {
        http_pool_discard(slot);
        if(!got_first_status && reused && attempt == 0)
        {
          retry_stale = 1;
        }
        else
        {
          resp.error = str8_lit("connection closed before HTTP status line");
        }
        break;
      }
      got_first_status = 1;

      // Parse "HTTP/1.x NNN ..."
      U64 sp1 = str8_find_needle(status_line, 0, str8_lit(" "), 0);
      if(sp1 >= status_line.size)
      {
        http_pool_discard(slot);
        resp.error = push_str8f(arena, "malformed HTTP status line: %.*s", str8_varg(status_line));
        break;
      }
      String8 after_ver = str8_skip_chop_whitespace(str8_skip(status_line, sp1 + 1));
      U64 sp2 = str8_find_needle(after_ver, 0, str8_lit(" "), 0);
      String8 code_str = str8_prefix(after_ver, sp2);
      resp.code = (HTTP_StatusCode)u64_from_str8(code_str, 10);

      MemoryZeroStruct(&resp.headers);
      B32 hdr_ok = 1;
      for(;;)
      {
        String8 hline = str8_zero();
        if(!http_reader_read_line(scratch.arena, &reader, &hline))
        {
          http_pool_discard(slot);
          resp.error = str8_lit("connection closed while reading HTTP headers");
          hdr_ok = 0;
          break;
        }
        if(hline.size == 0) { break; }
        U64 colon = str8_find_needle(hline, 0, str8_lit(":"), 0);
        if(colon < hline.size)
        {
          String8 name  = str8_skip_chop_whitespace(str8_prefix(hline, colon));
          String8 value = str8_skip_chop_whitespace(str8_skip(hline, colon + 1));
          if(name.size > 0)
          {
            http_header_list_push(arena, &resp.headers, name, value);
          }
        }
      }
      if(!hdr_ok) { break; }

      if(resp.code >= 100 && resp.code <= 199 && resp.code != 101)
      {
        continue;
      }
      break;
    }

    if(retry_stale)
    {
      continue;
    }
    if(resp.error.size > 0)
    {
      break;
    }

    // Read body (unless HEAD, 204, or 304)
    B32 framing_delimited = 1;
    if(params->method != HTTP_Method_Head && resp.code != HTTP_StatusCode_NoContent && resp.code != HTTP_StatusCode_NotModified)
    {
      String8 te = http_header_find(&resp.headers, str8_lit("Transfer-Encoding"));
      String8 cl = http_header_find(&resp.headers, str8_lit("Content-Length"));
      if(str8_find_needle(te, 0, str8_lit("chunked"), StringMatchFlag_CaseInsensitive) < te.size)
      {
        if(!http_reader_read_chunked(arena, &reader, &resp.body))
        {
          resp.error = str8_lit("failed to read chunked HTTP response body");
        }
      }
      else if(cl.size > 0)
      {
        U64 content_len = u64_from_str8(cl, 10);
        if(content_len > 0 && !http_reader_read_exact(arena, &reader, content_len, &resp.body))
        {
          resp.error = str8_lit("truncated HTTP response body");
        }
      }
      else
      {
        framing_delimited = 0;
        resp.body = http_reader_read_until_eof(arena, &reader);
      }
    }

    // Keep connection pooled only if framing is cleanly delimited and peer did not request close
    String8 conn_hdr = http_header_find(&resp.headers, str8_lit("Connection"));
    B32 peer_close = (str8_find_needle(conn_hdr, 0, str8_lit("close"), StringMatchFlag_CaseInsensitive) < conn_hdr.size);
    B32 reader_clean = (!reader.eof && !reader.err && reader.pos == reader.len);
    B32 can_keep = (resp.error.size == 0 && framing_delimited && !peer_close && reader_clean && slot->host_len > 0);
    if(!can_keep)
    {
      http_pool_discard(slot);
    }
    break;
  }

  scratch_end(scratch);
  return resp;
}

internal HTTP_Response
http_request(Arena *arena, HTTP_RequestParams *params)
{
  HTTP_RequestParams cur = *params;
  HTTP_Response resp = {0};
  U32 max_redirects = params->follow_redirects ? 5 : 0;

  for(U32 hop = 0; hop <= max_redirects; hop += 1)
  {
    resp = http_request_once(arena, &cur);
    if(resp.error.size > 0 || !params->follow_redirects)
    {
      break;
    }
    if(resp.code == 301 || resp.code == 302 || resp.code == 303 || resp.code == 307 || resp.code == 308)
    {
      String8 loc = http_header_find(&resp.headers, str8_lit("Location"));
      if(loc.size == 0) { break; }
      cur.url = loc;
      if(resp.code == 303)
      {
        cur.method = HTTP_Method_Get;
        cur.body   = str8_zero();
      }
      continue;
    }
    break;
  }
  return resp;
}

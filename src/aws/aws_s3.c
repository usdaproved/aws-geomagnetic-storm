////////////////////////////////
//~ SHA-256 / HMAC-SHA256 Helpers

internal void
aws_sha256_bytes(const void *data, U64 size, U8 digest_out[SHA256_DIGEST_SIZE])
{
  sha256_ctx ctx;
  sha256_init(&ctx);
  if(size > 0)
  {
    sha256_update(&ctx, data, (size_t)size);
  }
  sha256_finish(&ctx, digest_out);
}

internal String8
aws_hex_lower_from_bytes(Arena *arena, const U8 *bytes, U64 size)
{
  local_persist const char hex_digits[] = "0123456789abcdef";
  U8 *out = push_array_no_zero(arena, U8, size * 2 + 1);
  for(U64 i = 0; i < size; i += 1)
  {
    out[i * 2 + 0] = (U8)hex_digits[(bytes[i] >> 4) & 0xF];
    out[i * 2 + 1] = (U8)hex_digits[bytes[i] & 0xF];
  }
  out[size * 2] = 0;
  return str8(out, size * 2);
}

internal String8
aws_sha256_hex(Arena *arena, String8 data)
{
  U8 digest[SHA256_DIGEST_SIZE];
  aws_sha256_bytes(data.str, data.size, digest);
  return aws_hex_lower_from_bytes(arena, digest, SHA256_DIGEST_SIZE);
}

internal void
aws_hmac_sha256(const U8 *key, U64 key_size,
                const U8 *msg, U64 msg_size,
                U8 out[SHA256_DIGEST_SIZE])
{
  U8 k_block[SHA256_BLOCK_SIZE];
  MemoryZeroArray(k_block);
  if(key_size > SHA256_BLOCK_SIZE)
  {
    aws_sha256_bytes(key, key_size, k_block);
  }
  else if(key_size > 0)
  {
    MemoryCopy(k_block, key, key_size);
  }

  U8 i_pad[SHA256_BLOCK_SIZE];
  U8 o_pad[SHA256_BLOCK_SIZE];
  for(U64 i = 0; i < SHA256_BLOCK_SIZE; i += 1)
  {
    i_pad[i] = k_block[i] ^ 0x36;
    o_pad[i] = k_block[i] ^ 0x5c;
  }

  U8 inner[SHA256_DIGEST_SIZE];
  sha256_ctx ctx;
  sha256_init(&ctx);
  sha256_update(&ctx, i_pad, sizeof(i_pad));
  if(msg_size > 0)
  {
    sha256_update(&ctx, msg, (size_t)msg_size);
  }
  sha256_finish(&ctx, inner);

  sha256_init(&ctx);
  sha256_update(&ctx, o_pad, sizeof(o_pad));
  sha256_update(&ctx, inner, sizeof(inner));
  sha256_finish(&ctx, out);
}

////////////////////////////////
//~ URI Encoding & SigV4 Helpers

internal B32
aws_is_uri_unreserved(U8 c)
{
  return (('A' <= c && c <= 'Z') ||
          ('a' <= c && c <= 'z') ||
          ('0' <= c && c <= '9') ||
          c == '-' || c == '_' || c == '.' || c == '~');
}

internal String8
aws_uri_encode(Arena *arena, String8 input, B32 encode_slash)
{
  local_persist const char hex_upper[] = "0123456789ABCDEF";
  U8 *buf = push_array_no_zero(arena, U8, input.size * 3 + 1);
  U64 pos = 0;
  for(U64 i = 0; i < input.size; i += 1)
  {
    U8 c = input.str[i];
    if(aws_is_uri_unreserved(c) || (!encode_slash && c == '/'))
    {
      buf[pos++] = c;
    }
    else
    {
      buf[pos++] = '%';
      buf[pos++] = (U8)hex_upper[(c >> 4) & 0xF];
      buf[pos++] = (U8)hex_upper[c & 0xF];
    }
  }
  buf[pos] = 0;
  return str8(buf, pos);
}

typedef struct AWS_SigHeader AWS_SigHeader;
struct AWS_SigHeader
{
  String8 name_lower;
  String8 value_trimmed;
};

internal int
aws_str8_lex_cmp(String8 a, String8 b)
{
  U64 min_sz = Min(a.size, b.size);
  for(U64 i = 0; i < min_sz; i += 1)
  {
    if(a.str[i] < b.str[i]) { return -1; }
    if(a.str[i] > b.str[i]) { return  1; }
  }
  if(a.size < b.size) { return -1; }
  if(a.size > b.size) { return  1; }
  return 0;
}

internal String8
aws_s3_build_url_and_uri(Arena *arena,
                         AWS_S3_Config *cfg,
                         String8 key,
                         String8 *host_header_out,
                         String8 *canonical_uri_out)
{
  // Strip any leading slashes from key so we never emit "//key"
  while(key.size > 0 && key.str[0] == '/')
  {
    key = str8_skip(key, 1);
  }
  String8 enc_key = aws_uri_encode(arena, key, 0);

  if(cfg->endpoint_url.size > 0)
  {
    String8 ep = cfg->endpoint_url;
    while(ep.size > 0 && ep.str[ep.size - 1] == '/')
    {
      ep = str8_chop(ep, 1);
    }

    HTTP_URL parsed = {0};
    http_parse_url(ep, &parsed);
    B32 is_default_port = (!parsed.is_https && str8_match(parsed.port, str8_lit("80"), 0)) ||
                          ( parsed.is_https && str8_match(parsed.port, str8_lit("443"), 0));
    if(is_default_port)
    {
      *host_header_out = parsed.host;
    }
    else
    {
      *host_header_out = push_str8f(arena, "%.*s:%.*s", str8_varg(parsed.host), str8_varg(parsed.port));
    }

    String8 base_path = parsed.path;
    if(str8_match(base_path, str8_lit("/"), 0))
    {
      base_path = str8_zero();
    }
    else if(base_path.size > 0 && base_path.str[base_path.size - 1] == '/')
    {
      base_path = str8_chop(base_path, 1);
    }

    String8 enc_bucket = aws_uri_encode(arena, cfg->bucket, 1);
    *canonical_uri_out = push_str8f(arena, "%.*s/%.*s/%.*s",
                                    str8_varg(base_path),
                                    str8_varg(enc_bucket),
                                    str8_varg(enc_key));

    return push_str8f(arena, "%s://%.*s%.*s",
                      parsed.is_https ? "https" : "http",
                      str8_varg(*host_header_out),
                      str8_varg(*canonical_uri_out));
  }
  else
  {
    String8 host = push_str8f(arena, "%.*s.s3.%.*s.amazonaws.com",
                              str8_varg(cfg->bucket),
                              str8_varg(cfg->region));
    *host_header_out = host;
    *canonical_uri_out = push_str8f(arena, "/%.*s", str8_varg(enc_key));
    return push_str8f(arena, "https://%.*s%.*s",
                      str8_varg(host),
                      str8_varg(*canonical_uri_out));
  }
}

internal HTTP_Response
aws_s3_signed_request(Arena *arena,
                      AWS_S3_Config *cfg,
                      HTTP_Method method,
                      String8 key,
                      String8 body,
                      String8 content_type,
                      AWS_S3_PutCondition cond,
                      String8 expected_etag)
{
  Temp scratch = scratch_begin(&arena, 1);

  String8 host_header   = str8_zero();
  String8 canonical_uri = str8_zero();
  String8 url = aws_s3_build_url_and_uri(scratch.arena, cfg, key, &host_header, &canonical_uri);

  // Current UTC timestamp for SigV4
  time_t now = time(0);
  struct tm utc;
  MemoryZeroStruct(&utc);
  gmtime_r(&now, &utc);

  String8 amz_date = push_str8f(scratch.arena, "%04d%02d%02dT%02d%02d%02dZ",
                                utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday,
                                utc.tm_hour, utc.tm_min, utc.tm_sec);
  String8 date_stamp = str8_prefix(amz_date, 8);
  String8 payload_hash = aws_sha256_hex(scratch.arena, body);

  // Collect headers to sign (always includes host, x-amz-content-sha256, x-amz-date)
  AWS_SigHeader sig_headers[10];
  U64 sig_count = 0;

  sig_headers[sig_count++] = (AWS_SigHeader){ str8_lit("host"), host_header };
  sig_headers[sig_count++] = (AWS_SigHeader){ str8_lit("x-amz-content-sha256"), payload_hash };
  sig_headers[sig_count++] = (AWS_SigHeader){ str8_lit("x-amz-date"), amz_date };

  HTTP_HeaderList req_headers = {0};
  http_header_list_push(scratch.arena, &req_headers, str8_lit("x-amz-content-sha256"), payload_hash);
  http_header_list_push(scratch.arena, &req_headers, str8_lit("x-amz-date"), amz_date);

  if(cfg->session_token.size > 0)
  {
    sig_headers[sig_count++] = (AWS_SigHeader){ str8_lit("x-amz-security-token"), cfg->session_token };
    http_header_list_push(scratch.arena, &req_headers, str8_lit("x-amz-security-token"), cfg->session_token);
  }
  if(content_type.size > 0)
  {
    sig_headers[sig_count++] = (AWS_SigHeader){ str8_lit("content-type"), content_type };
    http_header_list_push(scratch.arena, &req_headers, str8_lit("content-type"), content_type);
  }
  if(cond == AWS_S3_PutCondition_IfMatch && expected_etag.size > 0)
  {
    sig_headers[sig_count++] = (AWS_SigHeader){ str8_lit("if-match"), expected_etag };
    http_header_list_push(scratch.arena, &req_headers, str8_lit("if-match"), expected_etag);
  }
  else if(cond == AWS_S3_PutCondition_IfNoneMatchAny)
  {
    sig_headers[sig_count++] = (AWS_SigHeader){ str8_lit("if-none-match"), str8_lit("*") };
    http_header_list_push(scratch.arena, &req_headers, str8_lit("if-none-match"), str8_lit("*"));
  }

  // Sort signed headers lexicographically by lowercase name
  for(U64 i = 1; i < sig_count; i += 1)
  {
    AWS_SigHeader cur = sig_headers[i];
    U64 j = i;
    while(j > 0 && aws_str8_lex_cmp(sig_headers[j - 1].name_lower, cur.name_lower) > 0)
    {
      sig_headers[j] = sig_headers[j - 1];
      j -= 1;
    }
    sig_headers[j] = cur;
  }

  // Build canonical headers & signed headers list
  String8List canon_hdr_list = {0};
  String8List signed_hdr_list = {0};
  for(U64 i = 0; i < sig_count; i += 1)
  {
    str8_list_pushf(scratch.arena, &canon_hdr_list, "%.*s:%.*s\n",
                    str8_varg(sig_headers[i].name_lower),
                    str8_varg(sig_headers[i].value_trimmed));
    if(i > 0)
    {
      str8_list_push(scratch.arena, &signed_hdr_list, str8_lit(";"));
    }
    str8_list_push(scratch.arena, &signed_hdr_list, sig_headers[i].name_lower);
  }
  String8 canonical_headers = str8_list_join(scratch.arena, &canon_hdr_list, 0);
  String8 signed_headers    = str8_list_join(scratch.arena, &signed_hdr_list, 0);

  // Canonical request
  const char *method_cstr = (method == HTTP_Method_Put) ? "PUT" : "GET";
  String8 canonical_request = push_str8f(
    scratch.arena,
    "%s\n"
    "%.*s\n"
    "\n"
    "%.*s\n"
    "%.*s\n"
    "%.*s",
    method_cstr,
    str8_varg(canonical_uri),
    str8_varg(canonical_headers),
    str8_varg(signed_headers),
    str8_varg(payload_hash));

  String8 canonical_request_hash = aws_sha256_hex(scratch.arena, canonical_request);

  String8 credential_scope = push_str8f(scratch.arena, "%.*s/%.*s/s3/aws4_request",
                                        str8_varg(date_stamp),
                                        str8_varg(cfg->region));

  String8 string_to_sign = push_str8f(
    scratch.arena,
    "AWS4-HMAC-SHA256\n"
    "%.*s\n"
    "%.*s\n"
    "%.*s",
    str8_varg(amz_date),
    str8_varg(credential_scope),
    str8_varg(canonical_request_hash));

  // Derive SigV4 signing key
  String8 k_secret = push_str8f(scratch.arena, "AWS4%.*s", str8_varg(cfg->secret_access_key));
  U8 k_date[SHA256_DIGEST_SIZE];
  U8 k_region[SHA256_DIGEST_SIZE];
  U8 k_service[SHA256_DIGEST_SIZE];
  U8 k_signing[SHA256_DIGEST_SIZE];
  U8 sig_bytes[SHA256_DIGEST_SIZE];

  aws_hmac_sha256(k_secret.str, k_secret.size, date_stamp.str, date_stamp.size, k_date);
  aws_hmac_sha256(k_date, sizeof(k_date), cfg->region.str, cfg->region.size, k_region);
  aws_hmac_sha256(k_region, sizeof(k_region), (const U8 *)"s3", 2, k_service);
  aws_hmac_sha256(k_service, sizeof(k_service), (const U8 *)"aws4_request", 12, k_signing);
  aws_hmac_sha256(k_signing, sizeof(k_signing), string_to_sign.str, string_to_sign.size, sig_bytes);

  String8 signature = aws_hex_lower_from_bytes(scratch.arena, sig_bytes, sizeof(sig_bytes));
  String8 auth_header = push_str8f(
    scratch.arena,
    "AWS4-HMAC-SHA256 Credential=%.*s/%.*s, SignedHeaders=%.*s, Signature=%.*s",
    str8_varg(cfg->access_key_id),
    str8_varg(credential_scope),
    str8_varg(signed_headers),
    str8_varg(signature));
  http_header_list_push(scratch.arena, &req_headers, str8_lit("Authorization"), auth_header);

  HTTP_RequestParams req = {0};
  req.method     = method;
  req.url        = url;
  req.headers    = req_headers;
  req.body       = body;
  req.timeout_ms = cfg->timeout_ms ? cfg->timeout_ms : 20000;

  HTTP_Response resp = http_request(arena, &req);
  scratch_end(scratch);
  return resp;
}

////////////////////////////////
//~ Public S3 API

internal String8
aws_env_str8(Arena *arena, const char *name)
{
  const char *val = getenv(name);
  if(val == 0 || val[0] == 0) { return str8_zero(); }
  return push_str8_copy(arena, str8_cstring(val));
}

internal AWS_S3_Config
aws_s3_config_from_env(Arena *arena)
{
  AWS_S3_Config cfg = {0};
  cfg.bucket            = aws_env_str8(arena, "BUCKET_NAME");
  cfg.region            = aws_env_str8(arena, "AWS_REGION");
  if(cfg.region.size == 0)
  {
    cfg.region = aws_env_str8(arena, "AWS_DEFAULT_REGION");
  }
  if(cfg.region.size == 0)
  {
    cfg.region = str8_lit("us-east-1");
  }
  cfg.access_key_id     = aws_env_str8(arena, "AWS_ACCESS_KEY_ID");
  cfg.secret_access_key = aws_env_str8(arena, "AWS_SECRET_ACCESS_KEY");
  cfg.session_token     = aws_env_str8(arena, "AWS_SESSION_TOKEN");
  cfg.endpoint_url      = aws_env_str8(arena, "S3_ENDPOINT_URL");
  cfg.timeout_ms        = 20000;
  return cfg;
}

internal String8
aws_s3_truncate_err_body(String8 body)
{
  if(body.size > 256)
  {
    return str8_prefix(body, 256);
  }
  return body;
}

internal AWS_S3_GetResult
aws_s3_get_object(Arena *arena, AWS_S3_Config *cfg, String8 key)
{
  AWS_S3_GetResult out = {0};
  if(cfg->bucket.size == 0)
  {
    out.error = str8_lit("BUCKET_NAME is not configured");
    return out;
  }
  if(cfg->access_key_id.size == 0 || cfg->secret_access_key.size == 0)
  {
    out.error = str8_lit("AWS credentials are not configured in environment");
    return out;
  }

  HTTP_Response resp = aws_s3_signed_request(
    arena, cfg, HTTP_Method_Get, key, str8_zero(), str8_zero(), AWS_S3_PutCondition_None, str8_zero());

  out.status_code = resp.code;
  if(resp.error.size > 0)
  {
    out.error = push_str8f(arena, "S3 GetObject transport error: %.*s", str8_varg(resp.error));
    return out;
  }

  if(resp.code == HTTP_StatusCode_OK)
  {
    out.ok    = 1;
    out.found = 1;
    out.etag  = http_header_find(&resp.headers, str8_lit("ETag"));
    out.body  = resp.body;
    return out;
  }

  if(resp.code == HTTP_StatusCode_NotFound)
  {
    out.ok    = 1;
    out.found = 0;
    return out;
  }

  String8 snippet = aws_s3_truncate_err_body(resp.body);
  out.error = push_str8f(arena, "S3 GetObject failed (HTTP %u): %.*s", resp.code, str8_varg(snippet));
  return out;
}

internal AWS_S3_PutResult
aws_s3_put_object(Arena *arena,
                  AWS_S3_Config *cfg,
                  String8 key,
                  String8 data,
                  String8 content_type,
                  AWS_S3_PutCondition cond,
                  String8 expected_etag)
{
  AWS_S3_PutResult out = {0};
  if(cfg->bucket.size == 0)
  {
    out.error = str8_lit("BUCKET_NAME is not configured");
    return out;
  }
  if(cfg->access_key_id.size == 0 || cfg->secret_access_key.size == 0)
  {
    out.error = str8_lit("AWS credentials are not configured in environment");
    return out;
  }

  HTTP_Response resp = aws_s3_signed_request(
    arena, cfg, HTTP_Method_Put, key, data, content_type, cond, expected_etag);

  out.status_code = resp.code;
  if(resp.error.size > 0)
  {
    out.error = push_str8f(arena, "S3 PutObject transport error: %.*s", str8_varg(resp.error));
    return out;
  }

  if(http_status_kind_from_code(resp.code) == HTTP_StatusKind_Successful)
  {
    out.ok   = 1;
    out.etag = http_header_find(&resp.headers, str8_lit("ETag"));
    return out;
  }

  if(resp.code == 412 || resp.code == HTTP_StatusCode_Conflict)
  {
    out.precondition_failed = 1;
    String8 snippet = aws_s3_truncate_err_body(resp.body);
    out.error = push_str8f(arena, "S3 PutObject precondition conflict (HTTP %u): %.*s",
                           resp.code, str8_varg(snippet));
    return out;
  }

  String8 snippet = aws_s3_truncate_err_body(resp.body);
  out.error = push_str8f(arena, "S3 PutObject failed (HTTP %u): %.*s", resp.code, str8_varg(snippet));
  return out;
}

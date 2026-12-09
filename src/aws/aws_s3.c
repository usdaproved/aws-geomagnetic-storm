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

internal String8
aws_base64_encode(Arena *arena, const U8 *data, U64 size)
{
  local_persist const char b64_table[] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  U64 out_len = ((size + 2) / 3) * 4;
  U8 *out = push_array_no_zero(arena, U8, out_len + 1);
  U64 pos = 0;
  for(U64 i = 0; i < size; i += 3)
  {
    U32 a = data[i];
    U32 b = (i + 1 < size) ? data[i + 1] : 0;
    U32 c = (i + 2 < size) ? data[i + 2] : 0;
    U32 triple = (a << 16) | (b << 8) | c;
    out[pos++] = (U8)b64_table[(triple >> 18) & 0x3F];
    out[pos++] = (U8)b64_table[(triple >> 12) & 0x3F];
    out[pos++] = (i + 1 < size) ? (U8)b64_table[(triple >> 6) & 0x3F] : '=';
    out[pos++] = (i + 2 < size) ? (U8)b64_table[triple & 0x3F] : '=';
  }
  out[pos] = 0;
  return str8(out, pos);
}

internal String8
aws_md5_base64(Arena *arena, String8 data)
{
  md5_ctx ctx;
  md5_init(&ctx);
  if(data.size > 0)
  {
    md5_update(&ctx, data.str, (size_t)data.size);
  }
  U8 digest[MD5_DIGEST_SIZE];
  md5_finish(&ctx, digest);
  return aws_base64_encode(arena, digest, MD5_DIGEST_SIZE);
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

typedef struct AWS_QueryParam AWS_QueryParam;
struct AWS_QueryParam
{
  String8 key;
  String8 value;
};

typedef struct AWS_S3_RequestParams AWS_S3_RequestParams;
struct AWS_S3_RequestParams
{
  HTTP_Method method;
  String8 key;
  AWS_QueryParam *query_params;
  U64 query_count;
  String8 body;
  String8 precomputed_sha256_hex;
  String8 content_type;
  String8 content_md5;
  AWS_S3_PutCondition cond;
  String8 expected_etag;
  AWS_S3_MetaHeader *meta_headers;
  U64 meta_count;
};

internal String8
aws_s3_build_canonical_query(Arena *arena, AWS_QueryParam *params, U64 count)
{
  if(count == 0 || params == 0)
  {
    return str8_zero();
  }

  AWS_QueryParam *enc = push_array(arena, AWS_QueryParam, count);
  for(U64 i = 0; i < count; i += 1)
  {
    enc[i].key   = aws_uri_encode(arena, params[i].key, 1);
    enc[i].value = aws_uri_encode(arena, params[i].value, 1);
  }

  for(U64 i = 1; i < count; i += 1)
  {
    AWS_QueryParam cur = enc[i];
    U64 j = i;
    while(j > 0)
    {
      int kc = aws_str8_lex_cmp(enc[j - 1].key, cur.key);
      if(kc > 0 || (kc == 0 && aws_str8_lex_cmp(enc[j - 1].value, cur.value) > 0))
      {
        enc[j] = enc[j - 1];
        j -= 1;
      }
      else
      {
        break;
      }
    }
    enc[j] = cur;
  }

  String8List parts = {0};
  for(U64 i = 0; i < count; i += 1)
  {
    if(i > 0)
    {
      str8_list_push(arena, &parts, str8_lit("&"));
    }
    str8_list_pushf(arena, &parts, "%.*s=%.*s", str8_varg(enc[i].key), str8_varg(enc[i].value));
  }
  return str8_list_join(arena, &parts, 0);
}

internal String8
aws_s3_build_url_and_uri(Arena *arena,
                         AWS_S3_Config *cfg,
                         String8 key,
                         String8 canonical_query,
                         String8 *host_header_out,
                         String8 *canonical_uri_out)
{
  // Strip any leading slashes from key so we never emit "//key"
  while(key.size > 0 && key.str[0] == '/')
  {
    key = str8_skip(key, 1);
  }
  String8 enc_key = aws_uri_encode(arena, key, 0);

  String8 base_url = str8_zero();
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
    if(enc_key.size > 0)
    {
      *canonical_uri_out = push_str8f(arena, "%.*s/%.*s/%.*s",
                                      str8_varg(base_path),
                                      str8_varg(enc_bucket),
                                      str8_varg(enc_key));
    }
    else
    {
      *canonical_uri_out = push_str8f(arena, "%.*s/%.*s",
                                      str8_varg(base_path),
                                      str8_varg(enc_bucket));
    }

    base_url = push_str8f(arena, "%s://%.*s%.*s",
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
    base_url = push_str8f(arena, "https://%.*s%.*s",
                          str8_varg(host),
                          str8_varg(*canonical_uri_out));
  }

  if(canonical_query.size > 0)
  {
    return push_str8f(arena, "%.*s?%.*s", str8_varg(base_url), str8_varg(canonical_query));
  }
  return base_url;
}

internal HTTP_Response
aws_s3_signed_request(Arena *arena, AWS_S3_Config *cfg, AWS_S3_RequestParams *params)
{
  Temp scratch = scratch_begin(&arena, 1);

  String8 canonical_query = aws_s3_build_canonical_query(scratch.arena, params->query_params, params->query_count);
  String8 host_header     = str8_zero();
  String8 canonical_uri   = str8_zero();
  String8 url = aws_s3_build_url_and_uri(scratch.arena, cfg, params->key, canonical_query,
                                         &host_header, &canonical_uri);

  // Current UTC timestamp for SigV4
  time_t now = time(0);
  struct tm utc;
  MemoryZeroStruct(&utc);
  gmtime_r(&now, &utc);

  String8 amz_date = push_str8f(scratch.arena, "%04d%02d%02dT%02d%02d%02dZ",
                                utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday,
                                utc.tm_hour, utc.tm_min, utc.tm_sec);
  String8 date_stamp = str8_prefix(amz_date, 8);
  String8 payload_hash = params->precomputed_sha256_hex.size > 0
    ? params->precomputed_sha256_hex
    : aws_sha256_hex(scratch.arena, params->body);

  // Collect headers to sign (always includes host, x-amz-content-sha256, x-amz-date)
  AWS_SigHeader sig_headers[24];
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
  if(params->content_type.size > 0)
  {
    sig_headers[sig_count++] = (AWS_SigHeader){ str8_lit("content-type"), params->content_type };
    http_header_list_push(scratch.arena, &req_headers, str8_lit("content-type"), params->content_type);
  }
  if(params->content_md5.size > 0)
  {
    sig_headers[sig_count++] = (AWS_SigHeader){ str8_lit("content-md5"), params->content_md5 };
    http_header_list_push(scratch.arena, &req_headers, str8_lit("Content-MD5"), params->content_md5);
  }
  if(params->cond == AWS_S3_PutCondition_IfMatch && params->expected_etag.size > 0)
  {
    sig_headers[sig_count++] = (AWS_SigHeader){ str8_lit("if-match"), params->expected_etag };
    http_header_list_push(scratch.arena, &req_headers, str8_lit("if-match"), params->expected_etag);
  }
  else if(params->cond == AWS_S3_PutCondition_IfNoneMatchAny)
  {
    sig_headers[sig_count++] = (AWS_SigHeader){ str8_lit("if-none-match"), str8_lit("*") };
    http_header_list_push(scratch.arena, &req_headers, str8_lit("if-none-match"), str8_lit("*"));
  }
  for(U64 i = 0; i < params->meta_count && sig_count < ArrayCount(sig_headers); i += 1)
  {
    AWS_S3_MetaHeader mh = params->meta_headers[i];
    if(mh.name_lower.size > 0 && mh.value.size > 0)
    {
      sig_headers[sig_count++] = (AWS_SigHeader){ mh.name_lower, mh.value };
      http_header_list_push(scratch.arena, &req_headers, mh.name_lower, mh.value);
    }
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
  const char *method_cstr = http_method_cstr(params->method);
  String8 canonical_request = push_str8f(
    scratch.arena,
    "%s\n"
    "%.*s\n"
    "%.*s\n"
    "%.*s\n"
    "%.*s\n"
    "%.*s",
    method_cstr,
    str8_varg(canonical_uri),
    str8_varg(canonical_query),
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
  req.method     = params->method;
  req.url        = url;
  req.headers    = req_headers;
  req.body       = params->body;
  req.timeout_ms = cfg->timeout_ms ? cfg->timeout_ms : 20000;

  HTTP_Response resp = http_request(arena, &req);
  scratch_end(scratch);
  return resp;
}

////////////////////////////////
//~ XML Helpers for ListObjectsV2 & DeleteObjects

internal String8
aws_xml_escape(Arena *arena, String8 input)
{
  String8List parts = {0};
  U64 chunk_start = 0;
  for(U64 i = 0; i < input.size; i += 1)
  {
    String8 esc = str8_zero();
    switch(input.str[i])
    {
      case '&':  esc = str8_lit("&amp;");  break;
      case '<':  esc = str8_lit("&lt;");   break;
      case '>':  esc = str8_lit("&gt;");   break;
      case '"':  esc = str8_lit("&quot;"); break;
      case '\'': esc = str8_lit("&apos;"); break;
      default: break;
    }
    if(esc.size > 0)
    {
      if(i > chunk_start)
      {
        str8_list_push(arena, &parts, str8_substr(input, r1u64(chunk_start, i)));
      }
      str8_list_push(arena, &parts, esc);
      chunk_start = i + 1;
    }
  }
  if(chunk_start < input.size)
  {
    str8_list_push(arena, &parts, str8_substr(input, r1u64(chunk_start, input.size)));
  }
  return str8_list_join(arena, &parts, 0);
}

internal String8
aws_xml_unescape(Arena *arena, String8 input)
{
  if(str8_find_needle(input, 0, str8_lit("&"), 0) >= input.size)
  {
    return push_str8_copy(arena, input);
  }
  U8 *buf = push_array_no_zero(arena, U8, input.size + 1);
  U64 pos = 0;
  for(U64 i = 0; i < input.size; )
  {
    if(input.str[i] == '&')
    {
      String8 rem = str8_skip(input, i);
      if(str8_match(rem, str8_lit("&amp;"), StringMatchFlag_RightSideSloppy))
      {
        buf[pos++] = '&'; i += 5; continue;
      }
      if(str8_match(rem, str8_lit("&lt;"), StringMatchFlag_RightSideSloppy))
      {
        buf[pos++] = '<'; i += 4; continue;
      }
      if(str8_match(rem, str8_lit("&gt;"), StringMatchFlag_RightSideSloppy))
      {
        buf[pos++] = '>'; i += 4; continue;
      }
      if(str8_match(rem, str8_lit("&quot;"), StringMatchFlag_RightSideSloppy))
      {
        buf[pos++] = '"'; i += 6; continue;
      }
      if(str8_match(rem, str8_lit("&apos;"), StringMatchFlag_RightSideSloppy))
      {
        buf[pos++] = '\''; i += 6; continue;
      }
    }
    buf[pos++] = input.str[i++];
  }
  buf[pos] = 0;
  return str8(buf, pos);
}

internal B32
aws_xml_find_next_tag(String8 xml,
                      U64 search_from,
                      String8 open_tag,
                      String8 close_tag,
                      String8 *inner_out,
                      U64 *next_pos_out)
{
  U64 open_pos = str8_find_needle(xml, search_from, open_tag, 0);
  if(open_pos >= xml.size) { return 0; }
  U64 inner_start = open_pos + open_tag.size;
  U64 close_pos = str8_find_needle(xml, inner_start, close_tag, 0);
  if(close_pos >= xml.size) { return 0; }
  *inner_out = str8_substr(xml, r1u64(inner_start, close_pos));
  *next_pos_out = close_pos + close_tag.size;
  return 1;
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

  AWS_S3_RequestParams req = {0};
  req.method = HTTP_Method_Get;
  req.key    = key;

  HTTP_Response resp = aws_s3_signed_request(arena, cfg, &req);

  out.status_code = resp.code;
  if(resp.error.size > 0)
  {
    out.error = push_str8f(arena, "S3 GetObject transport error: %.*s", str8_varg(resp.error));
    return out;
  }

  if(resp.code == HTTP_StatusCode_OK)
  {
    out.ok                = 1;
    out.found             = 1;
    out.etag              = http_header_find(&resp.headers, str8_lit("ETag"));
    out.meta_generation   = http_header_find(&resp.headers, str8_lit("x-amz-meta-generation"));
    out.meta_compacted_at = http_header_find(&resp.headers, str8_lit("x-amz-meta-compacted-at"));
    out.body              = resp.body;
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
                  String8 precomputed_sha256_hex,
                  String8 content_type,
                  AWS_S3_PutCondition cond,
                  String8 expected_etag,
                  AWS_S3_MetaHeader *meta_headers,
                  U64 meta_count)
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

  AWS_S3_RequestParams req = {0};
  req.method                 = HTTP_Method_Put;
  req.key                    = key;
  req.body                   = data;
  req.precomputed_sha256_hex = precomputed_sha256_hex;
  req.content_type           = content_type;
  req.cond                   = cond;
  req.expected_etag          = expected_etag;
  req.meta_headers           = meta_headers;
  req.meta_count             = meta_count;

  HTTP_Response resp = aws_s3_signed_request(arena, cfg, &req);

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

internal AWS_S3_ListResult
aws_s3_list_objects_v2(Arena *arena, AWS_S3_Config *cfg, String8 prefix)
{
  AWS_S3_ListResult out = {0};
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

  Temp scratch = scratch_begin(&arena, 1);
  String8List key_list = {0};
  String8 cont_token = str8_zero();

  for(;;)
  {
    AWS_QueryParam qparams[4];
    U64 qcount = 0;
    qparams[qcount++] = (AWS_QueryParam){ str8_lit("list-type"), str8_lit("2") };
    if(prefix.size > 0)
    {
      qparams[qcount++] = (AWS_QueryParam){ str8_lit("prefix"), prefix };
    }
    if(cont_token.size > 0)
    {
      qparams[qcount++] = (AWS_QueryParam){ str8_lit("continuation-token"), cont_token };
    }

    AWS_S3_RequestParams req = {0};
    req.method       = HTTP_Method_Get;
    req.key          = str8_zero();
    req.query_params = qparams;
    req.query_count  = qcount;

    HTTP_Response resp = aws_s3_signed_request(scratch.arena, cfg, &req);
    out.status_code = resp.code;
    if(resp.error.size > 0)
    {
      out.error = push_str8f(arena, "S3 ListObjectsV2 transport error: %.*s", str8_varg(resp.error));
      scratch_end(scratch);
      return out;
    }
    if(resp.code != HTTP_StatusCode_OK)
    {
      String8 snippet = aws_s3_truncate_err_body(resp.body);
      out.error = push_str8f(arena, "S3 ListObjectsV2 failed (HTTP %u): %.*s", resp.code, str8_varg(snippet));
      scratch_end(scratch);
      return out;
    }

    U64 pos = 0;
    String8 raw_key = str8_zero();
    while(aws_xml_find_next_tag(resp.body, pos, str8_lit("<Key>"), str8_lit("</Key>"), &raw_key, &pos))
    {
      String8 unescaped = aws_xml_unescape(arena, raw_key);
      if(unescaped.size > 0)
      {
        str8_list_push(scratch.arena, &key_list, unescaped);
      }
    }

    String8 trunc_val = str8_zero();
    U64 dummy_pos = 0;
    B32 is_truncated = 0;
    if(aws_xml_find_next_tag(resp.body, 0, str8_lit("<IsTruncated>"), str8_lit("</IsTruncated>"), &trunc_val, &dummy_pos))
    {
      is_truncated = str8_match(trunc_val, str8_lit("true"), StringMatchFlag_CaseInsensitive);
    }

    String8 next_tok_raw = str8_zero();
    if(is_truncated &&
       aws_xml_find_next_tag(resp.body, 0,
                             str8_lit("<NextContinuationToken>"),
                             str8_lit("</NextContinuationToken>"),
                             &next_tok_raw, &dummy_pos) &&
       next_tok_raw.size > 0)
    {
      cont_token = aws_xml_unescape(scratch.arena, next_tok_raw);
      continue;
    }
    break;
  }

  out.key_count = key_list.node_count;
  if(out.key_count > 0)
  {
    out.keys = push_array(arena, String8, out.key_count);
    U64 idx = 0;
    for(String8Node *n = key_list.first; n != 0; n = n->next, idx += 1)
    {
      out.keys[idx] = n->string;
    }
    // Sort lexicographically to guarantee sequential WAL order
    for(U64 i = 1; i < out.key_count; i += 1)
    {
      String8 cur = out.keys[i];
      U64 j = i;
      while(j > 0 && aws_str8_lex_cmp(out.keys[j - 1], cur) > 0)
      {
        out.keys[j] = out.keys[j - 1];
        j -= 1;
      }
      out.keys[j] = cur;
    }
  }

  out.ok = 1;
  scratch_end(scratch);
  return out;
}

internal AWS_S3_DeleteResult
aws_s3_delete_objects(Arena *arena, AWS_S3_Config *cfg, String8 *keys, U64 key_count)
{
  AWS_S3_DeleteResult out = {0};
  if(key_count == 0 || keys == 0)
  {
    out.ok = 1;
    return out;
  }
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

  for(U64 offset = 0; offset < key_count; )
  {
    Temp scratch = scratch_begin(&arena, 1);
    U64 batch_len = Min(key_count - offset, (U64)1000);

    String8List xml_parts = {0};
    str8_list_push(scratch.arena, &xml_parts,
                   str8_lit("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Delete xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\"><Quiet>true</Quiet>"));
    for(U64 i = 0; i < batch_len; i += 1)
    {
      String8 esc_key = aws_xml_escape(scratch.arena, keys[offset + i]);
      str8_list_pushf(scratch.arena, &xml_parts, "<Object><Key>%.*s</Key></Object>", str8_varg(esc_key));
    }
    str8_list_push(scratch.arena, &xml_parts, str8_lit("</Delete>"));
    String8 body = str8_list_join(scratch.arena, &xml_parts, 0);

    String8 content_md5 = aws_md5_base64(scratch.arena, body);
    AWS_QueryParam qparam = { str8_lit("delete"), str8_zero() };

    AWS_S3_RequestParams req = {0};
    req.method       = HTTP_Method_Post;
    req.key          = str8_zero();
    req.query_params = &qparam;
    req.query_count  = 1;
    req.body         = body;
    req.content_type = str8_lit("application/xml");
    req.content_md5  = content_md5;

    HTTP_Response resp = aws_s3_signed_request(scratch.arena, cfg, &req);
    out.status_code = resp.code;
    if(resp.error.size > 0)
    {
      out.error = push_str8f(arena, "S3 DeleteObjects transport error: %.*s", str8_varg(resp.error));
      scratch_end(scratch);
      return out;
    }
    if(http_status_kind_from_code(resp.code) != HTTP_StatusKind_Successful)
    {
      String8 snippet = aws_s3_truncate_err_body(resp.body);
      out.error = push_str8f(arena, "S3 DeleteObjects failed (HTTP %u): %.*s", resp.code, str8_varg(snippet));
      scratch_end(scratch);
      return out;
    }
    if(str8_find_needle(resp.body, 0, str8_lit("<Error>"), 0) < resp.body.size)
    {
      String8 snippet = aws_s3_truncate_err_body(resp.body);
      out.error = push_str8f(arena, "S3 DeleteObjects partial error: %.*s", str8_varg(snippet));
      scratch_end(scratch);
      return out;
    }

    out.deleted_count += batch_len;
    offset += batch_len;
    scratch_end(scratch);
  }

  out.ok = 1;
  return out;
}

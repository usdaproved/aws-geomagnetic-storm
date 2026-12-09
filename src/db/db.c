////////////////////////////////
//~ JSON String Unescaping & Base64 Helpers

internal int
db_hex_val(U8 c)
{
  if('0' <= c && c <= '9') { return (int)(c - '0'); }
  if('a' <= c && c <= 'f') { return 10 + (int)(c - 'a'); }
  if('A' <= c && c <= 'F') { return 10 + (int)(c - 'A'); }
  return -1;
}

internal B32
db_parse_hex4(const U8 *p, U32 *out)
{
  U32 val = 0;
  for(U64 i = 0; i < 4; i += 1)
  {
    int d = db_hex_val(p[i]);
    if(d < 0) { return 0; }
    val = (val << 4) | (U32)d;
  }
  *out = val;
  return 1;
}

internal B32
db_json_unescape(Arena *arena, String8 input, String8 *out, String8 *err_out)
{
  // Fast path if there are no backslashes
  B32 has_backslash = 0;
  for(U64 i = 0; i < input.size; i += 1)
  {
    if(input.str[i] == '\\') { has_backslash = 1; break; }
  }
  if(!has_backslash)
  {
    *out = push_str8_copy(arena, input);
    return 1;
  }

  // Output is never longer than input (UTF-8 encoding of \uXXXX is <= 4 bytes vs 6/12 input bytes)
  U8 *buf = push_array_no_zero(arena, U8, input.size + 1);
  U64 pos = 0;
  for(U64 i = 0; i < input.size; i += 1)
  {
    U8 c = input.str[i];
    if(c != '\\')
    {
      buf[pos++] = c;
      continue;
    }
    if(i + 1 >= input.size)
    {
      *err_out = str8_lit("Trailing backslash in JSON string literal");
      return 0;
    }
    U8 esc = input.str[++i];
    switch(esc)
    {
      case '"':  buf[pos++] = '"';  break;
      case '\\': buf[pos++] = '\\'; break;
      case '/':  buf[pos++] = '/';  break;
      case 'b':  buf[pos++] = '\b'; break;
      case 'f':  buf[pos++] = '\f'; break;
      case 'n':  buf[pos++] = '\n'; break;
      case 'r':  buf[pos++] = '\r'; break;
      case 't':  buf[pos++] = '\t'; break;
      case 'u':
      {
        if(i + 4 >= input.size)
        {
          *err_out = str8_lit("Truncated \\uXXXX escape in JSON string");
          return 0;
        }
        U32 cp = 0;
        if(!db_parse_hex4(input.str + i + 1, &cp))
        {
          *err_out = str8_lit("Invalid hex digits in \\uXXXX escape");
          return 0;
        }
        i += 4;
        // Handle UTF-16 surrogate pairs
        if(cp >= 0xD800 && cp <= 0xDBFF)
        {
          if(i + 6 < input.size && input.str[i + 1] == '\\' && input.str[i + 2] == 'u')
          {
            U32 lo = 0;
            if(db_parse_hex4(input.str + i + 3, &lo) && lo >= 0xDC00 && lo <= 0xDFFF)
            {
              cp = 0x10000 + (((cp - 0xD800) << 10) | (lo - 0xDC00));
              i += 6;
            }
          }
        }
        U32 enc_len = utf8_encode(buf + pos, cp);
        pos += enc_len;
      }break;
      default:
      {
        *err_out = push_str8f(arena, "Invalid JSON escape sequence '\\%c'", (char)esc);
        return 0;
      }break;
    }
  }
  buf[pos] = 0;
  *out = str8(buf, pos);
  return 1;
}

internal String8
db_base64_encode(Arena *arena, const U8 *data, U64 size)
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

internal int
db_base64_char_val(U8 c)
{
  if('A' <= c && c <= 'Z') { return (int)(c - 'A'); }
  if('a' <= c && c <= 'z') { return 26 + (int)(c - 'a'); }
  if('0' <= c && c <= '9') { return 52 + (int)(c - '0'); }
  if(c == '+') { return 62; }
  if(c == '/') { return 63; }
  return -1;
}

internal B32
db_base64_decode(Arena *arena, String8 input, String8 *out, String8 *err_out)
{
  U8 *buf = push_array_no_zero(arena, U8, (input.size / 4) * 3 + 4);
  U64 out_pos = 0;
  U32 vals[4];
  U32 count = 0;
  U32 pad = 0;

  for(U64 i = 0; i < input.size; i += 1)
  {
    U8 c = input.str[i];
    if(c == ' ' || c == '\t' || c == '\r' || c == '\n') { continue; }
    if(c == '=')
    {
      vals[count++] = 0;
      pad += 1;
    }
    else
    {
      if(pad > 0)
      {
        *err_out = str8_lit("Invalid base64 padding in blob parameter");
        return 0;
      }
      int v = db_base64_char_val(c);
      if(v < 0)
      {
        *err_out = str8_lit("Invalid base64 character in blob parameter");
        return 0;
      }
      vals[count++] = (U32)v;
    }

    if(count == 4)
    {
      if(pad > 2)
      {
        *err_out = str8_lit("Invalid base64 padding in blob parameter");
        return 0;
      }
      U32 triple = (vals[0] << 18) | (vals[1] << 12) | (vals[2] << 6) | vals[3];
      buf[out_pos++] = (U8)((triple >> 16) & 0xFF);
      if(pad < 2) { buf[out_pos++] = (U8)((triple >> 8) & 0xFF); }
      if(pad < 1) { buf[out_pos++] = (U8)(triple & 0xFF); }
      count = 0;
      pad = 0;
    }
  }

  if(count != 0)
  {
    *err_out = str8_lit("Truncated base64 string in blob parameter");
    return 0;
  }

  buf[out_pos] = 0;
  *out = str8(buf, out_pos);
  return 1;
}

////////////////////////////////
//~ Prepared Statement LRU Cache

internal void
db_stmt_cache_clear(DB_Context *ctx)
{
  for(U64 i = 0; i < DB_STMT_CACHE_CAP; i += 1)
  {
    DB_StmtCacheSlot *slot = &ctx->stmt_cache[i];
    if(slot->occupied)
    {
      if(slot->stmt != 0)
      {
        sqlite3_finalize(slot->stmt);
      }
      if(slot->sql_buf != 0)
      {
        sqlite3_free(slot->sql_buf);
      }
      MemoryZeroStruct(slot);
    }
  }
  ctx->cache_tick = 0;
}

internal void
db_stmt_cache_reset_all(DB_Context *ctx)
{
  for(U64 i = 0; i < DB_STMT_CACHE_CAP; i += 1)
  {
    if(ctx->stmt_cache[i].occupied && ctx->stmt_cache[i].stmt != 0)
    {
      sqlite3_reset(ctx->stmt_cache[i].stmt);
      sqlite3_clear_bindings(ctx->stmt_cache[i].stmt);
    }
  }
}

internal sqlite3_stmt *
db_stmt_prepare_cached(Arena *arena, DB_Context *ctx, String8 sql, String8 *err_out)
{
  U64 hash = u64_hash_from_str8(sql);

  // 1. Cache lookup
  for(U64 i = 0; i < DB_STMT_CACHE_CAP; i += 1)
  {
    DB_StmtCacheSlot *slot = &ctx->stmt_cache[i];
    if(slot->occupied && slot->sql_hash == hash && slot->sql_size == sql.size &&
       MemoryMatch(slot->sql_buf, sql.str, sql.size))
    {
      slot->last_used_tick = ++ctx->cache_tick;
      sqlite3_reset(slot->stmt);
      sqlite3_clear_bindings(slot->stmt);
      return slot->stmt;
    }
  }

  // 2. Prepare new statement
  const char *tail = 0;
  sqlite3_stmt *stmt = 0;
  int rc = sqlite3_prepare_v2(ctx->handle, (const char *)sql.str, (int)sql.size, &stmt, &tail);
  if(rc != SQLITE_OK)
  {
    *err_out = push_str8f(arena, "SQL prepare error: %s", sqlite3_errmsg(ctx->handle));
    return 0;
  }
  if(stmt == 0)
  {
    *err_out = str8_lit("SQL string contains no executable statement");
    return 0;
  }

  // 3. Reject multiple statements smuggled into a single `sql` string
  if(tail != 0)
  {
    const char *end = (const char *)sql.str + sql.size;
    if(tail < end)
    {
      sqlite3_stmt *extra = 0;
      const char *extra_tail = 0;
      int rc2 = sqlite3_prepare_v2(ctx->handle, tail, (int)(end - tail), &extra, &extra_tail);
      if(extra != 0)
      {
        sqlite3_finalize(extra);
        sqlite3_finalize(stmt);
        *err_out = str8_lit("Multiple SQL statements in one 'sql' string are not allowed; use 'statements' array");
        return 0;
      }
      if(rc2 != SQLITE_OK)
      {
        sqlite3_finalize(stmt);
        *err_out = push_str8f(arena, "SQL syntax error after statement: %s", sqlite3_errmsg(ctx->handle));
        return 0;
      }
    }
  }

  // 4. Find free slot or evict least-recently-used
  U64 target_idx = 0;
  B32 found_free = 0;
  U64 oldest_tick = max_U64;
  for(U64 i = 0; i < DB_STMT_CACHE_CAP; i += 1)
  {
    if(!ctx->stmt_cache[i].occupied)
    {
      target_idx = i;
      found_free = 1;
      break;
    }
    if(ctx->stmt_cache[i].last_used_tick < oldest_tick)
    {
      oldest_tick = ctx->stmt_cache[i].last_used_tick;
      target_idx = i;
    }
  }

  DB_StmtCacheSlot *slot = &ctx->stmt_cache[target_idx];
  if(!found_free && slot->occupied)
  {
    if(slot->stmt != 0) { sqlite3_finalize(slot->stmt); }
    if(slot->sql_buf != 0) { sqlite3_free(slot->sql_buf); }
    MemoryZeroStruct(slot);
  }

  char *sql_copy = (char *)sqlite3_malloc64(sql.size + 1);
  if(sql_copy == 0)
  {
    sqlite3_finalize(stmt);
    *err_out = str8_lit("Out of memory caching SQL statement");
    return 0;
  }
  MemoryCopy(sql_copy, sql.str, sql.size);
  sql_copy[sql.size] = 0;

  slot->occupied       = 1;
  slot->sql_hash       = hash;
  slot->last_used_tick = ++ctx->cache_tick;
  slot->sql_buf        = sql_copy;
  slot->sql_size       = sql.size;
  slot->stmt           = stmt;
  return stmt;
}

////////////////////////////////
//~ Local File Helpers & Config

internal B32
db_write_file_flags(const char *path, const U8 *data, U64 size, int open_flags)
{
  int fd = open(path, open_flags, 0600);
  if(fd < 0) { return 0; }
  U64 written = 0;
  while(written < size)
  {
    ssize_t n = write(fd, data + written, (size_t)(size - written));
    if(n < 0)
    {
      if(errno == EINTR) { continue; }
      close(fd);
      return 0;
    }
    if(n == 0)
    {
      close(fd);
      return 0;
    }
    written += (U64)n;
  }
  close(fd);
  return 1;
}

internal B32
db_write_file_all(const char *path, const U8 *data, U64 size)
{
  return db_write_file_flags(path, data, size, O_WRONLY | O_CREAT | O_TRUNC);
}

internal B32
db_append_file_all(const char *path, const U8 *data, U64 size)
{
  return db_write_file_flags(path, data, size, O_WRONLY | O_CREAT | O_APPEND);
}

internal B32
db_read_file_range(Arena *arena, const char *path, U64 offset, U64 length, String8 *out)
{
  int fd = open(path, O_RDONLY);
  if(fd < 0) { return 0; }

  U8 *buf = push_array_no_zero(arena, U8, length + 1);
  U64 got = 0;
  while(got < length)
  {
    ssize_t n = pread(fd, buf + got, (size_t)(length - got), (off_t)(offset + got));
    if(n < 0)
    {
      if(errno == EINTR) { continue; }
      close(fd);
      return 0;
    }
    if(n == 0)
    {
      close(fd);
      return 0;
    }
    got += (U64)n;
  }
  close(fd);
  buf[length] = 0;
  *out = str8(buf, length);
  return 1;
}

internal B32
db_read_file_all(Arena *arena, const char *path, String8 *out)
{
  struct stat st;
  if(stat(path, &st) != 0 || st.st_size < 0) { return 0; }
  U64 size = (U64)st.st_size;
  if(size == 0)
  {
    *out = str8_zero();
    return 1;
  }
  return db_read_file_range(arena, path, 0, size, out);
}

internal void
db_unlink_local_files(DB_Context *ctx)
{
  if(ctx->local_wal_path[0] != 0) { unlink(ctx->local_wal_path); }
  if(ctx->local_shm_path[0] != 0) { unlink(ctx->local_shm_path); }
  if(ctx->local_db_path[0]  != 0) { unlink(ctx->local_db_path);  }
}

internal U64
db_env_u64(const char *name, U64 default_val)
{
  const char *val = getenv(name);
  if(val == 0 || val[0] == 0) { return default_val; }
  char *endptr = 0;
  errno = 0;
  unsigned long long parsed = strtoull(val, &endptr, 10);
  if(errno == ERANGE || endptr == val || *endptr != 0)
  {
    return default_val;
  }
  return (U64)parsed;
}

internal void
db_config_from_env(Arena *arena, DB_Context *ctx)
{
  ctx->s3 = aws_s3_config_from_env(arena);

  const char *db_key_env = getenv("DB_KEY");
  ctx->db_key = (db_key_env != 0 && db_key_env[0] != 0)
    ? push_str8_copy(arena, str8_cstring(db_key_env))
    : str8_lit("db.sqlite");

  const char *wal_prefix_env = getenv("WAL_PREFIX");
  String8 wp = (wal_prefix_env != 0 && wal_prefix_env[0] != 0)
    ? push_str8_copy(arena, str8_cstring(wal_prefix_env))
    : str8_lit("wal");
  while(wp.size > 0 && wp.str[0] == '/') { wp = str8_skip(wp, 1); }
  while(wp.size > 0 && wp.str[wp.size - 1] == '/') { wp = str8_chop(wp, 1); }
  ctx->wal_prefix = (wp.size > 0) ? wp : str8_lit("wal");

  ctx->compact_max_wal_segments = db_env_u64("COMPACT_MAX_WAL_SEGMENTS", 32);
  ctx->compact_max_wal_bytes    = db_env_u64("COMPACT_MAX_WAL_BYTES", 4 * 1024 * 1024);
  ctx->compact_max_age_seconds  = db_env_u64("COMPACT_MAX_AGE_SECONDS", 86400);

  const char *local_path_env = getenv("DB_LOCAL_PATH");
  if(local_path_env != 0 && local_path_env[0] != 0)
  {
    snprintf(ctx->local_db_path, sizeof(ctx->local_db_path), "%s", local_path_env);
  }
  else
  {
    snprintf(ctx->local_db_path, sizeof(ctx->local_db_path), "/tmp/geomagnetic_storm_%d.sqlite", (int)getpid());
  }
  snprintf(ctx->local_wal_path, sizeof(ctx->local_wal_path), "%s-wal", ctx->local_db_path);
  snprintf(ctx->local_shm_path, sizeof(ctx->local_shm_path), "%s-shm", ctx->local_db_path);
}

////////////////////////////////
//~ DB Lifecycle, WAL Deltas & Compaction

internal int
db_wal_commit_hook(void *user_data, sqlite3 *db, const char *db_name, int n_pages)
{
  (void)db;
  (void)db_name;
  DB_Context *ctx = (DB_Context *)user_data;
  ctx->wal_hook_called = 1;
  ctx->committed_wal_frames = (n_pages > 0) ? (U64)n_pages : 0;
  return SQLITE_OK;
}

internal U64
db_query_u64_pragma(sqlite3 *db, const char *pragma_sql, U64 default_val)
{
  sqlite3_stmt *stmt = 0;
  U64 result = default_val;
  if(sqlite3_prepare_v2(db, pragma_sql, -1, &stmt, 0) == SQLITE_OK && stmt != 0)
  {
    if(sqlite3_step(stmt) == SQLITE_ROW)
    {
      sqlite3_int64 v = sqlite3_column_int64(stmt, 0);
      if(v > 0) { result = (U64)v; }
    }
    sqlite3_finalize(stmt);
  }
  return result;
}

internal void
db_set_etag(DB_Context *ctx, String8 etag)
{
  U64 copy_len = Min(etag.size, sizeof(ctx->etag_buf) - 1);
  if(copy_len > 0)
  {
    MemoryCopy(ctx->etag_buf, etag.str, copy_len);
  }
  ctx->etag_buf[copy_len] = 0;
  ctx->etag_size = copy_len;
}

internal String8
db_get_etag(DB_Context *ctx)
{
  return str8((U8 *)ctx->etag_buf, ctx->etag_size);
}

internal void
db_close_local(DB_Context *ctx)
{
  db_stmt_cache_clear(ctx);
  if(ctx->handle != 0)
  {
    sqlite3_close_v2(ctx->handle);
    ctx->handle = 0;
  }
  db_unlink_local_files(ctx);
  ctx->loaded = 0;
  ctx->has_remote_object = 0;
  ctx->etag_size = 0;
  ctx->etag_buf[0] = 0;
  ctx->generation = 0;
  ctx->last_compacted_unix = 0;
  ctx->page_size = 0;
  ctx->wal_seq = 0;
  ctx->synced_wal_frames = 0;
  ctx->synced_wal_bytes = 0;
  ctx->wal_hook_called = 0;
  ctx->committed_wal_frames = 0;
}

internal B32
db_parse_wal_seq_from_key(String8 key, U64 *seq_out)
{
  if(key.size < 4 || !str8_match(str8_postfix(key, 4), str8_lit(".wal"), 0))
  {
    return 0;
  }
  String8 stem = str8_chop(key, 4);
  U64 last_slash = 0;
  B32 has_slash = 0;
  for(U64 i = 0; i < stem.size; i += 1)
  {
    if(stem.str[i] == '/')
    {
      last_slash = i;
      has_slash = 1;
    }
  }
  String8 num_part = has_slash ? str8_skip(stem, last_slash + 1) : stem;
  if(num_part.size == 0) { return 0; }
  for(U64 i = 0; i < num_part.size; i += 1)
  {
    if(num_part.str[i] < '0' || num_part.str[i] > '9') { return 0; }
  }
  *seq_out = u64_from_str8(num_part, 10);
  return 1;
}

internal B32
db_parse_wal_gen_from_key(String8 wal_prefix, String8 key, U64 *gen_out)
{
  if(key.size <= wal_prefix.size + 1) { return 0; }
  if(!MemoryMatch(key.str, wal_prefix.str, wal_prefix.size) || key.str[wal_prefix.size] != '/')
  {
    return 0;
  }
  String8 after_prefix = str8_skip(key, wal_prefix.size + 1);
  U64 slash = str8_find_needle(after_prefix, 0, str8_lit("/"), 0);
  if(slash == 0 || slash >= after_prefix.size) { return 0; }
  String8 gen_str = str8_prefix(after_prefix, slash);
  for(U64 i = 0; i < gen_str.size; i += 1)
  {
    if(gen_str.str[i] < '0' || gen_str.str[i] > '9') { return 0; }
  }
  *gen_out = u64_from_str8(gen_str, 10);
  return 1;
}

internal B32
db_init_from_s3(Arena *arena, DB_Context *ctx, String8 *err_out)
{
  db_close_local(ctx);

  Temp scratch = scratch_begin(&arena, 1);
  AWS_S3_GetResult get = aws_s3_get_object(scratch.arena, &ctx->s3, ctx->db_key);
  if(!get.ok)
  {
    *err_out = push_str8_copy(arena, get.error);
    scratch_end(scratch);
    return 0;
  }

  U64 loaded_gen = 0;
  U64 loaded_compacted_at = 0;
  U64 loaded_wal_seq = 0;
  U64 loaded_wal_count = 0;
  U64 total_wal_bytes = 0;

  if(get.found && get.body.size > 0)
  {
    if(!db_write_file_all(ctx->local_db_path, get.body.str, get.body.size))
    {
      *err_out = push_str8f(arena, "Failed to write base database to %s (errno=%d)", ctx->local_db_path, errno);
      scratch_end(scratch);
      return 0;
    }

    db_set_etag(ctx, get.etag);
    ctx->has_remote_object = 1;

    if(get.meta_generation.size > 0)
    {
      loaded_gen = u64_from_str8(get.meta_generation, 10);
    }
    if(get.meta_compacted_at.size > 0)
    {
      loaded_compacted_at = u64_from_str8(get.meta_compacted_at, 10);
    }

    // Download and concatenate all WAL delta segments for this generation
    if(loaded_gen > 0)
    {
      String8 gen_prefix = push_str8f(scratch.arena, "%.*s/%08llu/",
                                      str8_varg(ctx->wal_prefix),
                                      (unsigned long long)loaded_gen);
      AWS_S3_ListResult list = aws_s3_list_objects_v2(scratch.arena, &ctx->s3, gen_prefix);
      if(!list.ok)
      {
        db_unlink_local_files(ctx);
        *err_out = push_str8_copy(arena, list.error);
        scratch_end(scratch);
        return 0;
      }

      for(U64 i = 0; i < list.key_count; i += 1)
      {
        String8 wal_key = list.keys[i];
        U64 parsed_seq = 0;
        if(!db_parse_wal_seq_from_key(wal_key, &parsed_seq))
        {
          continue;
        }

        Temp wal_scratch = scratch_begin(&scratch.arena, 1);
        AWS_S3_GetResult wal_get = aws_s3_get_object(wal_scratch.arena, &ctx->s3, wal_key);
        if(!wal_get.ok || !wal_get.found)
        {
          *err_out = wal_get.error.size > 0
            ? push_str8_copy(arena, wal_get.error)
            : push_str8f(arena, "WAL segment disappeared during cold start: %.*s", str8_varg(wal_key));
          scratch_end(wal_scratch);
          db_unlink_local_files(ctx);
          scratch_end(scratch);
          return 0;
        }
        if(wal_get.body.size > 0)
        {
          if(!db_append_file_all(ctx->local_wal_path, wal_get.body.str, wal_get.body.size))
          {
            *err_out = push_str8f(arena, "Failed to append WAL segment %.*s to %s (errno=%d)",
                                  str8_varg(wal_key), ctx->local_wal_path, errno);
            scratch_end(wal_scratch);
            db_unlink_local_files(ctx);
            scratch_end(scratch);
            return 0;
          }
          total_wal_bytes += wal_get.body.size;
        }
        loaded_wal_count += 1;
        if(parsed_seq > loaded_wal_seq)
        {
          loaded_wal_seq = parsed_seq;
        }
        scratch_end(wal_scratch);
      }
    }

    fprintf(stderr, "[db] loaded s3://%.*s/%.*s (%llu bytes, etag=%.*s, gen=%llu, wal_segs=%llu, wal_bytes=%llu)\n",
            str8_varg(ctx->s3.bucket), str8_varg(ctx->db_key),
            (unsigned long long)get.body.size, str8_varg(get.etag),
            (unsigned long long)loaded_gen,
            (unsigned long long)loaded_wal_count,
            (unsigned long long)total_wal_bytes);
  }
  else
  {
    ctx->has_remote_object = get.found ? 1 : 0;
    if(get.found) { db_set_etag(ctx, get.etag); }
    fprintf(stderr, "[db] initialized empty local WAL database (s3://%.*s/%.*s not found)\n",
            str8_varg(ctx->s3.bucket), str8_varg(ctx->db_key));
  }

  sqlite3 *db = 0;
  int rc = sqlite3_open_v2(ctx->local_db_path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, 0);
  if(rc != SQLITE_OK || db == 0)
  {
    *err_out = push_str8f(arena, "sqlite3_open_v2 failed: %s", db ? sqlite3_errmsg(db) : "OOM");
    if(db != 0) { sqlite3_close_v2(db); }
    db_unlink_local_files(ctx);
    scratch_end(scratch);
    return 0;
  }

  // Configure WAL mode with manual compaction checkpointing
  char *pragma_err = 0;
  rc = sqlite3_exec(
    db,
    "PRAGMA wal_autocheckpoint = 0;"
    "PRAGMA synchronous = OFF;"
    "PRAGMA foreign_keys = ON;"
    "PRAGMA journal_mode = WAL;"
    "PRAGMA schema_version;",
    0, 0, &pragma_err);
  if(rc != SQLITE_OK)
  {
    *err_out = push_str8f(arena, "SQLite WAL init failed: %s", pragma_err ? pragma_err : sqlite3_errmsg(db));
    if(pragma_err) { sqlite3_free(pragma_err); }
    sqlite3_close_v2(db);
    db_unlink_local_files(ctx);
    scratch_end(scratch);
    return 0;
  }

  U64 page_size = db_query_u64_pragma(db, "PRAGMA page_size;", 4096);
  U64 frame_size = 24 + page_size;
  U64 synced_frames = 0;
  if(total_wal_bytes > 0)
  {
    if(total_wal_bytes < 32 || ((total_wal_bytes - 32) % frame_size) != 0)
    {
      *err_out = push_str8f(arena, "Corrupt WAL byte length %llu for page_size=%llu",
                            (unsigned long long)total_wal_bytes, (unsigned long long)page_size);
      sqlite3_close_v2(db);
      db_unlink_local_files(ctx);
      scratch_end(scratch);
      return 0;
    }
    synced_frames = (total_wal_bytes - 32) / frame_size;
  }

  sqlite3_wal_hook(db, db_wal_commit_hook, ctx);

  ctx->handle               = db;
  ctx->loaded               = 1;
  ctx->generation           = loaded_gen;
  ctx->last_compacted_unix  = loaded_compacted_at;
  ctx->page_size            = page_size;
  ctx->wal_seq              = loaded_wal_seq;
  ctx->synced_wal_frames    = synced_frames;
  ctx->committed_wal_frames = synced_frames;
  ctx->synced_wal_bytes     = total_wal_bytes;
  ctx->wal_hook_called      = 0;

  scratch_end(scratch);
  return 1;
}

internal void
db_sweep_old_wal_objects(Arena *arena, DB_Context *ctx, U64 current_gen)
{
  if(current_gen <= 1) { return; }
  Temp scratch = scratch_begin(&arena, 1);

  String8 all_wal_prefix = push_str8f(scratch.arena, "%.*s/", str8_varg(ctx->wal_prefix));
  AWS_S3_ListResult list = aws_s3_list_objects_v2(scratch.arena, &ctx->s3, all_wal_prefix);
  if(!list.ok)
  {
    fprintf(stderr, "[db] warning: failed to list old WAL objects for cleanup: %.*s\n", str8_varg(list.error));
    scratch_end(scratch);
    return;
  }

  if(list.key_count > 0)
  {
    String8 *to_delete = push_array(scratch.arena, String8, list.key_count);
    U64 del_count = 0;
    for(U64 i = 0; i < list.key_count; i += 1)
    {
      U64 key_gen = 0;
      if(db_parse_wal_gen_from_key(ctx->wal_prefix, list.keys[i], &key_gen) && key_gen < current_gen)
      {
        to_delete[del_count++] = list.keys[i];
      }
    }
    if(del_count > 0)
    {
      AWS_S3_DeleteResult del = aws_s3_delete_objects(scratch.arena, &ctx->s3, to_delete, del_count);
      if(!del.ok)
      {
        fprintf(stderr, "[db] warning: failed to delete %llu old WAL object(s): %.*s\n",
                (unsigned long long)del_count, str8_varg(del.error));
      }
      else
      {
        fprintf(stderr, "[db] swept %llu old WAL object(s) (< gen %llu)\n",
                (unsigned long long)del.deleted_count, (unsigned long long)current_gen);
      }
    }
  }

  scratch_end(scratch);
}

internal B32
db_compact_and_upload(Arena *arena, DB_Context *ctx, String8 *err_type_out, String8 *err_msg_out)
{
  Temp scratch = scratch_begin(&arena, 1);
  db_stmt_cache_reset_all(ctx);

  int pn_log = 0;
  int pn_ckpt = 0;
  int rc = sqlite3_wal_checkpoint_v2(ctx->handle, "main", SQLITE_CHECKPOINT_TRUNCATE, &pn_log, &pn_ckpt);
  if(rc != SQLITE_OK || (pn_log > 0 && pn_ckpt < pn_log))
  {
    fprintf(stderr, "[db] sqlite3_wal_checkpoint_v2 failed (rc=%d, log=%d, ckpt=%d); reloading from S3\n",
            rc, pn_log, pn_ckpt);
    String8 reload_err = str8_zero();
    db_init_from_s3(scratch.arena, ctx, &reload_err);
    *err_type_out = str8_lit("CompactionError");
    *err_msg_out = push_str8f(arena, "Failed to checkpoint WAL (rc=%d, log=%d, ckpt=%d)", rc, pn_log, pn_ckpt);
    scratch_end(scratch);
    return 0;
  }

  String8 base_bytes = str8_zero();
  if(!db_read_file_all(scratch.arena, ctx->local_db_path, &base_bytes) || base_bytes.size == 0)
  {
    String8 reload_err = str8_zero();
    db_init_from_s3(scratch.arena, ctx, &reload_err);
    *err_type_out = str8_lit("CompactionError");
    *err_msg_out = str8_lit("Failed to read compacted SQLite database file from /tmp");
    scratch_end(scratch);
    return 0;
  }

  U64 new_gen = ctx->generation + 1;
  U64 now_unix = (U64)time(0);
  String8 gen_str = push_str8f(scratch.arena, "%llu", (unsigned long long)new_gen);
  String8 ts_str  = push_str8f(scratch.arena, "%llu", (unsigned long long)now_unix);

  AWS_S3_MetaHeader meta[2] = {
    { str8_lit("x-amz-meta-generation"),   gen_str },
    { str8_lit("x-amz-meta-compacted-at"), ts_str  },
  };

  AWS_S3_PutCondition cond = ctx->has_remote_object
    ? AWS_S3_PutCondition_IfMatch
    : AWS_S3_PutCondition_IfNoneMatchAny;
  String8 expected_etag = db_get_etag(ctx);

  AWS_S3_PutResult put = aws_s3_put_object(
    scratch.arena,
    &ctx->s3,
    ctx->db_key,
    base_bytes,
    str8_zero(),
    str8_lit("application/x-sqlite3"),
    cond,
    expected_etag,
    meta,
    ArrayCount(meta));

  if(!put.ok)
  {
    fprintf(stderr, "[db] S3 compaction PutObject failed (%.*s); reloading from S3\n",
            str8_varg(put.error));
    String8 reload_err = str8_zero();
    if(!db_init_from_s3(scratch.arena, ctx, &reload_err))
    {
      fprintf(stderr, "[db] reload after compaction failure also failed: %.*s\n", str8_varg(reload_err));
    }
    *err_type_out = put.precondition_failed ? str8_lit("ConflictError") : str8_lit("S3WriteError");
    *err_msg_out  = push_str8_copy(arena, put.error);
    scratch_end(scratch);
    return 0;
  }

  db_set_etag(ctx, put.etag);
  ctx->has_remote_object    = 1;
  ctx->generation           = new_gen;
  ctx->last_compacted_unix  = now_unix;
  ctx->wal_seq              = 0;
  ctx->synced_wal_frames    = 0;
  ctx->committed_wal_frames = 0;
  ctx->synced_wal_bytes     = 0;

  fprintf(stderr, "[db] compacted s3://%.*s/%.*s (%llu bytes, gen=%llu, etag=%.*s)\n",
          str8_varg(ctx->s3.bucket), str8_varg(ctx->db_key),
          (unsigned long long)base_bytes.size, (unsigned long long)new_gen, str8_varg(put.etag));

  db_sweep_old_wal_objects(scratch.arena, ctx, new_gen);

  scratch_end(scratch);
  return 1;
}

internal B32
db_upload_wal_delta(Arena *arena, DB_Context *ctx, String8 *err_type_out, String8 *err_msg_out)
{
  Temp scratch = scratch_begin(&arena, 1);

  U64 frame_size = 24 + ctx->page_size;
  U64 start_off  = (ctx->synced_wal_frames == 0) ? 0 : (32 + ctx->synced_wal_frames * frame_size);
  U64 end_off    = 32 + ctx->committed_wal_frames * frame_size;
  U64 slice_len  = (end_off > start_off) ? (end_off - start_off) : 0;

  String8 wal_slice = str8_zero();
  if(slice_len == 0 || !db_read_file_range(scratch.arena, ctx->local_wal_path, start_off, slice_len, &wal_slice))
  {
    fprintf(stderr, "[db] failed to read WAL delta [%llu..%llu) from %s; reloading from S3\n",
            (unsigned long long)start_off, (unsigned long long)end_off, ctx->local_wal_path);
    String8 reload_err = str8_zero();
    db_init_from_s3(scratch.arena, ctx, &reload_err);
    *err_type_out = str8_lit("DatabaseSerializeError");
    *err_msg_out  = str8_lit("Failed to read committed WAL frames from /tmp");
    scratch_end(scratch);
    return 0;
  }

  U64 next_seq = ctx->wal_seq + 1;
  String8 wal_key = push_str8f(scratch.arena, "%.*s/%08llu/%08llu.wal",
                               str8_varg(ctx->wal_prefix),
                               (unsigned long long)ctx->generation,
                               (unsigned long long)next_seq);

  AWS_S3_PutResult put = aws_s3_put_object(
    scratch.arena,
    &ctx->s3,
    wal_key,
    wal_slice,
    str8_zero(),
    str8_lit("application/octet-stream"),
    AWS_S3_PutCondition_IfNoneMatchAny,
    str8_zero(),
    0, 0);

  if(!put.ok)
  {
    fprintf(stderr, "[db] S3 WAL PutObject failed (%.*s); reloading from S3\n",
            str8_varg(put.error));
    String8 reload_err = str8_zero();
    if(!db_init_from_s3(scratch.arena, ctx, &reload_err))
    {
      fprintf(stderr, "[db] reload after WAL write failure also failed: %.*s\n", str8_varg(reload_err));
    }
    *err_type_out = put.precondition_failed ? str8_lit("ConflictError") : str8_lit("S3WriteError");
    *err_msg_out  = push_str8_copy(arena, put.error);
    scratch_end(scratch);
    return 0;
  }

  ctx->wal_seq           = next_seq;
  ctx->synced_wal_frames = ctx->committed_wal_frames;
  ctx->synced_wal_bytes  = end_off;

  fprintf(stderr, "[db] uploaded WAL delta s3://%.*s/%.*s (%llu bytes, frames=%llu, seq=%llu)\n",
          str8_varg(ctx->s3.bucket), str8_varg(wal_key),
          (unsigned long long)wal_slice.size,
          (unsigned long long)ctx->synced_wal_frames,
          (unsigned long long)next_seq);

  scratch_end(scratch);
  return 1;
}

internal void
db_shutdown(DB_Context *ctx)
{
  db_close_local(ctx);
}

////////////////////////////////
//~ Parameter Binding & Query Parsing

typedef struct DB_ParsedStmt DB_ParsedStmt;
struct DB_ParsedStmt
{
  String8 sql;
  MD_Node *params_container; // nil if no params
};

internal B32
db_bind_params_from_md_array(Arena *arena, sqlite3_stmt *stmt, MD_Node *params_node, String8 *err_out)
{
  int expected = sqlite3_bind_parameter_count(stmt);
  if(md_node_is_nil(params_node))
  {
    if(expected != 0)
    {
      *err_out = push_str8f(arena, "Statement expects %d parameter(s), but none were provided", expected);
      return 0;
    }
    return 1;
  }

  if(!(params_node->flags & MD_NodeFlag_HasBracketLeft))
  {
    *err_out = str8_lit("'params' must be a JSON array");
    return 0;
  }

  int param_idx = 0;
  for(MD_Node *n = params_node->first; !md_node_is_nil(n); n = n->next)
  {
    param_idx += 1;
    if(param_idx > expected)
    {
      *err_out = push_str8f(arena, "Too many parameters: statement expects %d", expected);
      return 0;
    }

    int rc = SQLITE_OK;

    if(n->flags & MD_NodeFlag_StringLiteral)
    {
      String8 unescaped = str8_zero();
      if(!db_json_unescape(arena, n->string, &unescaped, err_out))
      {
        return 0;
      }
      rc = sqlite3_bind_text64(stmt, param_idx, (const char *)unescaped.str, unescaped.size,
                               SQLITE_TRANSIENT, SQLITE_UTF8);
    }
    else if(n->flags & MD_NodeFlag_Numeric)
    {
      // Reassemble scientific notation split by mdesk on signed exponents (e.g. 1.5e-3 or 1e+5)
      String8 num_str = n->string;
      if(num_str.size > 0 && !(n->flags & MD_NodeFlag_IsBeforeComma))
      {
        U8 last_ch = num_str.str[num_str.size - 1];
        if((last_ch == 'e' || last_ch == 'E') && !md_node_is_nil(n->next))
        {
          MD_Node *next1 = n->next;
          if((next1->flags & MD_NodeFlag_Numeric) && !(next1->flags & MD_NodeFlag_IsAfterComma) &&
             next1->string.size > 0 && next1->string.str[0] == '-')
          {
            num_str = push_str8f(arena, "%.*s%.*s", str8_varg(num_str), str8_varg(next1->string));
            n = next1;
          }
          else if((next1->flags & MD_NodeFlag_Symbol) && !(next1->flags & MD_NodeFlag_IsAfterComma) &&
                  (str8_match(next1->string, str8_lit("+"), 0) || str8_match(next1->string, str8_lit("-"), 0)) &&
                  !md_node_is_nil(next1->next) && (next1->next->flags & MD_NodeFlag_Numeric))
          {
            MD_Node *next2 = next1->next;
            num_str = push_str8f(arena, "%.*s%.*s%.*s",
                                 str8_varg(num_str), str8_varg(next1->string), str8_varg(next2->string));
            n = next2;
          }
        }
      }

      B32 is_float = 0;
      for(U64 k = 0; k < num_str.size; k += 1)
      {
        U8 ch = num_str.str[k];
        if(ch == '.' || ch == 'e' || ch == 'E')
        {
          is_float = 1;
          break;
        }
      }

      String8 num_cstr = push_str8_copy(arena, num_str);
      if(is_float)
      {
        char *endptr = 0;
        double val = strtod((const char *)num_cstr.str, &endptr);
        if(endptr != (char *)(num_cstr.str + num_cstr.size))
        {
          *err_out = push_str8f(arena, "Invalid floating-point parameter #%d: '%.*s'", param_idx, str8_varg(num_str));
          return 0;
        }
        rc = sqlite3_bind_double(stmt, param_idx, val);
      }
      else
      {
        char *endptr = 0;
        errno = 0;
        long long val = strtoll((const char *)num_cstr.str, &endptr, 10);
        if(errno == ERANGE || endptr != (char *)(num_cstr.str + num_cstr.size))
        {
          *err_out = push_str8f(arena, "Invalid 64-bit integer parameter #%d: '%.*s'", param_idx, str8_varg(num_str));
          return 0;
        }
        rc = sqlite3_bind_int64(stmt, param_idx, (sqlite3_int64)val);
      }
    }
    else if(n->flags & MD_NodeFlag_Identifier)
    {
      if(str8_match(n->string, str8_lit("null"), 0))
      {
        rc = sqlite3_bind_null(stmt, param_idx);
      }
      else if(str8_match(n->string, str8_lit("true"), 0))
      {
        rc = sqlite3_bind_int64(stmt, param_idx, 1);
      }
      else if(str8_match(n->string, str8_lit("false"), 0))
      {
        rc = sqlite3_bind_int64(stmt, param_idx, 0);
      }
      else
      {
        *err_out = push_str8f(arena, "Unsupported identifier '%.*s' in parameter #%d",
                              str8_varg(n->string), param_idx);
        return 0;
      }
    }
    else if(n->flags & MD_NodeFlag_HasBraceLeft)
    {
      MD_Node *blob_key = md_child_from_string(n, str8_lit("blob"), 0);
      if(md_node_is_nil(blob_key) || md_node_is_nil(blob_key->first) ||
         !(blob_key->first->flags & MD_NodeFlag_StringLiteral))
      {
        *err_out = push_str8f(arena, "Object parameter #%d must have the form {\"blob\": \"<base64>\"}", param_idx);
        return 0;
      }
      String8 b64_str = str8_zero();
      if(!db_json_unescape(arena, blob_key->first->string, &b64_str, err_out))
      {
        return 0;
      }
      String8 raw_bytes = str8_zero();
      if(!db_base64_decode(arena, b64_str, &raw_bytes, err_out))
      {
        return 0;
      }
      rc = sqlite3_bind_blob64(stmt, param_idx, raw_bytes.str, raw_bytes.size, SQLITE_TRANSIENT);
    }
    else
    {
      *err_out = push_str8f(arena, "Unsupported JSON value type in parameter #%d", param_idx);
      return 0;
    }

    if(rc != SQLITE_OK)
    {
      *err_out = push_str8f(arena, "sqlite3_bind failed for parameter #%d: %s",
                            param_idx, sqlite3_errmsg(sqlite3_db_handle(stmt)));
      return 0;
    }
  }

  if(param_idx != expected)
  {
    *err_out = push_str8f(arena, "Parameter count mismatch: expected %d, got %d", expected, param_idx);
    return 0;
  }

  return 1;
}

internal B32
db_parse_stmt_object(Arena *arena, MD_Node *obj, DB_ParsedStmt *out, String8 *err_out)
{
  MemoryZeroStruct(out);
  if(md_node_is_nil(obj) || !(obj->flags & MD_NodeFlag_HasBraceLeft))
  {
    *err_out = str8_lit("Statement entry must be a JSON object");
    return 0;
  }

  MD_Node *sql_key = md_child_from_string(obj, str8_lit("sql"), 0);
  if(md_node_is_nil(sql_key) || md_node_is_nil(sql_key->first) ||
     !(sql_key->first->flags & MD_NodeFlag_StringLiteral))
  {
    *err_out = str8_lit("Missing or non-string 'sql' field");
    return 0;
  }

  if(!db_json_unescape(arena, sql_key->first->string, &out->sql, err_out))
  {
    return 0;
  }

  out->params_container = md_child_from_string(obj, str8_lit("params"), 0);
  return 1;
}

////////////////////////////////
//~ JSON Response Serialization

internal void
db_json_append_column_value(Arena *arena, String8List *out, sqlite3_stmt *stmt, int col)
{
  int type = sqlite3_column_type(stmt, col);
  switch(type)
  {
    case SQLITE_NULL:
    {
      str8_list_push(arena, out, str8_lit("null"));
    }break;
    case SQLITE_INTEGER:
    {
      sqlite3_int64 v = sqlite3_column_int64(stmt, col);
      str8_list_pushf(arena, out, "%lld", (long long)v);
    }break;
    case SQLITE_FLOAT:
    {
      double v = sqlite3_column_double(stmt, col);
      if(!isfinite(v))
      {
        str8_list_push(arena, out, str8_lit("null"));
      }
      else
      {
        str8_list_pushf(arena, out, "%.17g", v);
      }
    }break;
    case SQLITE_TEXT:
    {
      const unsigned char *txt = sqlite3_column_text(stmt, col);
      int bytes = sqlite3_column_bytes(stmt, col);
      String8 raw = str8((U8 *)txt, (U64)(bytes > 0 ? bytes : 0));
      String8 esc = lambda_json_escape(arena, raw);
      str8_list_pushf(arena, out, "\"%.*s\"", str8_varg(esc));
    }break;
    case SQLITE_BLOB:
    {
      const void *blob = sqlite3_column_blob(stmt, col);
      int bytes = sqlite3_column_bytes(stmt, col);
      String8 b64 = db_base64_encode(arena, (const U8 *)blob, (U64)(bytes > 0 ? bytes : 0));
      str8_list_pushf(arena, out, "{\"blob\":\"%.*s\"}", str8_varg(b64));
    }break;
    default:
    {
      str8_list_push(arena, out, str8_lit("null"));
    }break;
  }
}

internal B32
db_execute_single_stmt(Arena *arena,
                       DB_Context *ctx,
                       sqlite3_stmt *stmt,
                       B32 is_readonly,
                       String8List *json_out,
                       String8 *err_out)
{
  int col_count = sqlite3_column_count(stmt);

  str8_list_push(arena, json_out, str8_lit("{\"columns\":["));
  for(int c = 0; c < col_count; c += 1)
  {
    if(c > 0) { str8_list_push(arena, json_out, str8_lit(",")); }
    const char *cname = sqlite3_column_name(stmt, c);
    String8 esc = lambda_json_escape(arena, str8_cstring(cname ? cname : ""));
    str8_list_pushf(arena, json_out, "\"%.*s\"", str8_varg(esc));
  }
  str8_list_push(arena, json_out, str8_lit("],\"rows\":["));

  U64 row_idx = 0;
  for(;;)
  {
    int rc = sqlite3_step(stmt);
    if(rc == SQLITE_ROW)
    {
      if(row_idx > 0) { str8_list_push(arena, json_out, str8_lit(",")); }
      str8_list_push(arena, json_out, str8_lit("["));
      for(int c = 0; c < col_count; c += 1)
      {
        if(c > 0) { str8_list_push(arena, json_out, str8_lit(",")); }
        db_json_append_column_value(arena, json_out, stmt, c);
      }
      str8_list_push(arena, json_out, str8_lit("]"));
      row_idx += 1;
    }
    else if(rc == SQLITE_DONE)
    {
      break;
    }
    else
    {
      *err_out = push_str8f(arena, "SQL execution error (%d): %s", rc, sqlite3_errmsg(ctx->handle));
      sqlite3_reset(stmt);
      sqlite3_clear_bindings(stmt);
      return 0;
    }
  }

  sqlite3_int64 changes = is_readonly ? 0 : sqlite3_changes64(ctx->handle);
  sqlite3_int64 last_id = (!is_readonly && changes > 0) ? sqlite3_last_insert_rowid(ctx->handle) : 0;

  sqlite3_reset(stmt);
  sqlite3_clear_bindings(stmt);

  str8_list_pushf(arena, json_out,
                  "],\"changes\":%lld,\"last_insert_rowid\":%lld}",
                  (long long)changes, (long long)last_id);
  return 1;
}

////////////////////////////////
//~ Lambda Event Handler

internal Lambda_Result
db_handle_lambda_event(Arena *arena, DB_Context *ctx, Lambda_Event *event)
{
  // 1. Ensure DB is loaded (recover automatically if a previous write failure invalidated local state)
  if(!ctx->loaded)
  {
    String8 load_err = str8_zero();
    if(!db_init_from_s3(arena, ctx, &load_err))
    {
      return lambda_err(str8_lit("DatabaseLoadError"), load_err);
    }
  }

  // 2. Parse JSON request payload using mdesk
  MD_TokenizeResult tok = md_tokenize_from_text(arena, event->payload);
  if(tok.msgs.worst_message_kind >= MD_MsgKind_Error)
  {
    String8 msg = tok.msgs.first ? tok.msgs.first->string : str8_lit("Invalid JSON syntax");
    return lambda_err(str8_lit("InvalidRequestError"), msg);
  }
  MD_ParseResult parse = md_parse_from_text_tokens(arena, str8_lit("event.json"), event->payload, tok.tokens);
  if(parse.msgs.worst_message_kind >= MD_MsgKind_Error)
  {
    String8 msg = parse.msgs.first ? parse.msgs.first->string : str8_lit("Malformed JSON payload");
    return lambda_err(str8_lit("InvalidRequestError"), msg);
  }

  MD_Node *root_obj = parse.root->first;
  if(md_node_is_nil(root_obj) || !(root_obj->flags & MD_NodeFlag_HasBraceLeft))
  {
    return lambda_err(str8_lit("InvalidRequestError"), str8_lit("Event payload must be a JSON object"));
  }

  // 3. Extract statement list: either {"statements":[...]} or single {"sql":"...","params":[...]}
  DB_ParsedStmt *parsed_stmts = 0;
  U64 stmt_count = 0;
  String8 parse_err = str8_zero();

  MD_Node *stmts_key = md_child_from_string(root_obj, str8_lit("statements"), 0);
  if(!md_node_is_nil(stmts_key))
  {
    if(!(stmts_key->flags & MD_NodeFlag_HasBracketLeft))
    {
      return lambda_err(str8_lit("InvalidRequestError"), str8_lit("'statements' must be a JSON array"));
    }
    stmt_count = md_child_count_from_node(stmts_key);
    if(stmt_count == 0)
    {
      return lambda_err(str8_lit("InvalidRequestError"), str8_lit("'statements' array cannot be empty"));
    }
    parsed_stmts = push_array(arena, DB_ParsedStmt, stmt_count);
    U64 idx = 0;
    for(MD_Node *entry = stmts_key->first; !md_node_is_nil(entry); entry = entry->next, idx += 1)
    {
      if(!db_parse_stmt_object(arena, entry, &parsed_stmts[idx], &parse_err))
      {
        return lambda_err(str8_lit("InvalidRequestError"),
                          push_str8f(arena, "statements[%llu]: %.*s", (unsigned long long)idx, str8_varg(parse_err)));
      }
    }
  }
  else
  {
    stmt_count = 1;
    parsed_stmts = push_array(arena, DB_ParsedStmt, 1);
    if(!db_parse_stmt_object(arena, root_obj, &parsed_stmts[0], &parse_err))
    {
      return lambda_err(str8_lit("InvalidRequestError"), parse_err);
    }
  }

  // 4. Execute statements (wrap multi-statement batches in BEGIN IMMEDIATE ... COMMIT)
  ctx->wal_hook_called = 0;

  B32 use_tx = (stmt_count > 1);
  if(use_tx)
  {
    char *tx_err = 0;
    int rc = sqlite3_exec(ctx->handle, "BEGIN IMMEDIATE;", 0, 0, &tx_err);
    if(rc != SQLITE_OK)
    {
      String8 msg = push_str8f(arena, "Failed to begin transaction: %s", tx_err ? tx_err : sqlite3_errmsg(ctx->handle));
      if(tx_err) { sqlite3_free(tx_err); }
      return lambda_err(str8_lit("SqlExecutionError"), msg);
    }
  }

  B32 any_non_readonly = 0;
  String8List results_json = {0};
  str8_list_push(arena, &results_json, str8_lit("{\"results\":["));

  for(U64 i = 0; i < stmt_count; i += 1)
  {
    if(i > 0) { str8_list_push(arena, &results_json, str8_lit(",")); }

    String8 err = str8_zero();
    sqlite3_stmt *stmt = db_stmt_prepare_cached(arena, ctx, parsed_stmts[i].sql, &err);
    if(stmt == 0)
    {
      if(use_tx) { sqlite3_exec(ctx->handle, "ROLLBACK;", 0, 0, 0); }
      return lambda_err(str8_lit("SqlPrepareError"), err);
    }

    if(!db_bind_params_from_md_array(arena, stmt, parsed_stmts[i].params_container, &err))
    {
      sqlite3_reset(stmt);
      sqlite3_clear_bindings(stmt);
      if(use_tx) { sqlite3_exec(ctx->handle, "ROLLBACK;", 0, 0, 0); }
      return lambda_err(str8_lit("SqlBindError"), err);
    }

    B32 is_readonly = (sqlite3_stmt_readonly(stmt) != 0);
    if(!is_readonly)
    {
      any_non_readonly = 1;
    }

    if(!db_execute_single_stmt(arena, ctx, stmt, is_readonly, &results_json, &err))
    {
      if(use_tx) { sqlite3_exec(ctx->handle, "ROLLBACK;", 0, 0, 0); }
      return lambda_err(str8_lit("SqlExecutionError"), err);
    }
  }

  if(use_tx)
  {
    char *tx_err = 0;
    int rc = sqlite3_exec(ctx->handle, "COMMIT;", 0, 0, &tx_err);
    if(rc != SQLITE_OK)
    {
      String8 msg = push_str8f(arena, "Failed to commit transaction: %s", tx_err ? tx_err : sqlite3_errmsg(ctx->handle));
      if(tx_err) { sqlite3_free(tx_err); }
      sqlite3_exec(ctx->handle, "ROLLBACK;", 0, 0, 0);
      return lambda_err(str8_lit("SqlExecutionError"), msg);
    }
  }

  // Guard against callers leaving an open manual transaction across invocations
  if(sqlite3_get_autocommit(ctx->handle) == 0)
  {
    sqlite3_exec(ctx->handle, "ROLLBACK;", 0, 0, 0);
    return lambda_err(str8_lit("InvalidTransactionError"),
                      str8_lit("Open transaction left uncommitted at end of invocation; use 'statements' array for multi-statement transactions"));
  }

  // 5. Persist committed WAL changes (either as a small WAL delta or full compaction)
  B32 db_modified = 0;
  B32 compacted   = 0;
  if(any_non_readonly && ctx->wal_hook_called)
  {
    U64 frame_size = 24 + ctx->page_size;
    B32 wal_reset = (ctx->committed_wal_frames <= ctx->synced_wal_frames);
    U64 projected_segments = ctx->wal_seq + 1;
    U64 projected_wal_bytes = 32 + ctx->committed_wal_frames * frame_size;
    U64 now_unix = (U64)time(0);
    U64 age_sec = (ctx->last_compacted_unix > 0 && now_unix > ctx->last_compacted_unix)
      ? (now_unix - ctx->last_compacted_unix)
      : 0;

    B32 should_compact = (!ctx->has_remote_object ||
                          ctx->generation == 0 ||
                          wal_reset ||
                          (ctx->compact_max_wal_segments > 0 && projected_segments > ctx->compact_max_wal_segments) ||
                          (ctx->compact_max_wal_bytes > 0 && projected_wal_bytes > ctx->compact_max_wal_bytes) ||
                          (ctx->wal_seq > 0 && ctx->compact_max_age_seconds > 0 && age_sec >= ctx->compact_max_age_seconds));

    String8 err_type = str8_zero();
    String8 err_msg  = str8_zero();
    if(should_compact)
    {
      if(!db_compact_and_upload(arena, ctx, &err_type, &err_msg))
      {
        return lambda_err(err_type, err_msg);
      }
      db_modified = 1;
      compacted   = 1;
    }
    else
    {
      if(!db_upload_wal_delta(arena, ctx, &err_type, &err_msg))
      {
        return lambda_err(err_type, err_msg);
      }
      db_modified = 1;
    }
  }

  // 6. Finalize JSON response
  String8 etag = db_get_etag(ctx);
  if(etag.size > 0)
  {
    String8 esc_etag = lambda_json_escape(arena, etag);
    str8_list_pushf(arena, &results_json,
                    "],\"db_modified\":%s,\"etag\":\"%.*s\",\"generation\":%llu,\"wal_seq\":%llu,\"compacted\":%s}",
                    db_modified ? "true" : "false",
                    str8_varg(esc_etag),
                    (unsigned long long)ctx->generation,
                    (unsigned long long)ctx->wal_seq,
                    compacted ? "true" : "false");
  }
  else
  {
    str8_list_pushf(arena, &results_json,
                    "],\"db_modified\":%s,\"etag\":null,\"generation\":%llu,\"wal_seq\":%llu,\"compacted\":%s}",
                    db_modified ? "true" : "false",
                    (unsigned long long)ctx->generation,
                    (unsigned long long)ctx->wal_seq,
                    compacted ? "true" : "false");
  }

  String8 response_json = str8_list_join(arena, &results_json, 0);
  return lambda_ok(response_json);
}

#ifndef DB_H
#define DB_H

////////////////////////////////
//~ Statement Cache

#define DB_STMT_CACHE_CAP 128

typedef struct DB_StmtCacheSlot DB_StmtCacheSlot;
struct DB_StmtCacheSlot
{
  B32 occupied;
  U64 sql_hash;
  U64 last_used_tick;
  char *sql_buf;
  U64 sql_size;
  sqlite3_stmt *stmt;
};

////////////////////////////////
//~ Database Engine Context

typedef struct DB_Context DB_Context;
struct DB_Context
{
  AWS_S3_Config s3;
  String8 db_key;
  String8 wal_prefix;

  // Compaction policy thresholds
  U64 compact_max_wal_segments;
  U64 compact_max_wal_bytes;
  U64 compact_max_age_seconds;

  // Local /tmp file paths for SQLite WAL mode
  char local_db_path[256];
  char local_wal_path[272];
  char local_shm_path[272];

  sqlite3 *handle;
  B32 loaded;
  B32 has_remote_object;

  char etag_buf[256];
  U64 etag_size;

  // Manifest-free WAL generation state
  U64 generation;
  U64 last_compacted_unix;
  U64 page_size;
  U64 wal_seq;
  U64 synced_wal_frames;
  U64 synced_wal_bytes;

  // Updated by sqlite3_wal_hook on each commit
  B32 wal_hook_called;
  U64 committed_wal_frames;

  U64 cache_tick;
  DB_StmtCacheSlot stmt_cache[DB_STMT_CACHE_CAP];
};

////////////////////////////////
//~ Lifecycle & Invocation API

internal void          db_config_from_env(Arena *arena, DB_Context *ctx);
internal B32           db_init_from_s3(Arena *scratch_arena, DB_Context *ctx, String8 *err_out);
internal void          db_shutdown(DB_Context *ctx);
internal Lambda_Result db_handle_lambda_event(Arena *arena, DB_Context *ctx, Lambda_Event *event);

#endif // DB_H

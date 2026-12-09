////////////////////////////////
//~ Build Options

#define BUILD_TITLE "AWS Geomagnetic Storm SQLite Lambda"
#define BUILD_CONSOLE_INTERFACE 1
#define BUILD_VERSION_MAJOR 0
#define BUILD_VERSION_MINOR 2
#define BUILD_VERSION_PATCH 0

////////////////////////////////
//~ Includes

//- [h]
#include "base/base_inc.h"
#include "mdesk/mdesk_inc.h"
#include "http/http_inc.h"
#include "lambda/lambda_inc.h"
#include "aws/aws_inc.h"
#include "db/db_inc.h"

//- [c]
#include "base/base_inc.c"
#include "mdesk/mdesk_inc.c"
#include "http/http_inc.c"
#include "lambda/lambda_inc.c"
#include "aws/aws_inc.c"
#include "db/db_inc.c"

////////////////////////////////
//~ Lambda Handler

internal Lambda_Result
app_handle_event(Arena *arena, Lambda_Event *event, void *user_data)
{
  DB_Context *db_ctx = (DB_Context *)user_data;

  fprintf(stderr, "[app] handling invocation request_id=%.*s payload_bytes=%llu\n",
          str8_varg(event->request_id), (unsigned long long)event->payload.size);

  return db_handle_lambda_event(arena, db_ctx, event);
}

////////////////////////////////
//~ Entry Point

internal void
entry_point(CmdLine *cmdline)
{
  if(cmd_line_has_flag(cmdline, str8_lit("version")))
  {
    fprintf(stdout, "%s (SQLite %s)\n", BUILD_TITLE_STRING_LITERAL, sqlite3_libversion());
    return;
  }

  setvbuf(stderr, 0, _IONBF, 0);
  setvbuf(stdout, 0, _IONBF, 0);

  Arena *app_arena = arena_alloc();
  DB_Context db_ctx = {0};
  db_config_from_env(app_arena, &db_ctx);

  fprintf(stderr,
          "[app] cold start (version=%s, sqlite=%s, bucket=%.*s, key=%.*s, wal_prefix=%.*s, "
          "compact_segs=%llu, compact_bytes=%llu, compact_age=%llus)\n",
          BUILD_VERSION_STRING_LITERAL, sqlite3_libversion(),
          str8_varg(db_ctx.s3.bucket), str8_varg(db_ctx.db_key), str8_varg(db_ctx.wal_prefix),
          (unsigned long long)db_ctx.compact_max_wal_segments,
          (unsigned long long)db_ctx.compact_max_wal_bytes,
          (unsigned long long)db_ctx.compact_max_age_seconds);

  // Load initial database from S3 during Lambda Init phase
  Temp init_scratch = scratch_begin(0, 0);
  String8 init_err = str8_zero();
  if(!db_init_from_s3(init_scratch.arena, &db_ctx, &init_err))
  {
    fprintf(stderr, "[app] fatal init error: %.*s\n", str8_varg(init_err));
    const char *api_env = getenv("AWS_LAMBDA_RUNTIME_API");
    if(api_env != 0 && api_env[0] != 0)
    {
      lambda_post_init_error(str8_cstring(api_env), str8_lit("Runtime.InitError"), init_err);
    }
    scratch_end(init_scratch);
    db_shutdown(&db_ctx);
    http_shutdown();
    arena_release(app_arena);
    abort_self(1);
    return;
  }
  scratch_end(init_scratch);

  int exit_code = lambda_run(app_handle_event, &db_ctx);
  db_shutdown(&db_ctx);
  http_shutdown();
  arena_release(app_arena);

  if(exit_code != 0)
  {
    abort_self((U64)exit_code);
  }
}

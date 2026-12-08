////////////////////////////////
//~ Build Options

#define BUILD_TITLE "AWS Geomagnetic Storm Lambda"
#define BUILD_CONSOLE_INTERFACE 1
#define BUILD_VERSION_MAJOR 0
#define BUILD_VERSION_MINOR 1
#define BUILD_VERSION_PATCH 0

////////////////////////////////
//~ Includes

//- [h]
#include "base/base_inc.h"
#include "http/http_inc.h"
#include "lambda/lambda_inc.h"

//- [c]
#include "base/base_inc.c"
#include "http/http_inc.c"
#include "lambda/lambda_inc.c"

////////////////////////////////
//~ Application Context

typedef struct App_Context App_Context;
struct App_Context
{
  String8 bucket_name;
};

////////////////////////////////
//~ Lambda Handler

internal Lambda_Result
app_handle_event(Arena *arena, Lambda_Event *event, void *user_data)
{
  App_Context *ctx = (App_Context *)user_data;

  fprintf(stderr, "[app] handling invocation request_id=%.*s payload_bytes=%llu\n",
          str8_varg(event->request_id), (unsigned long long)event->payload.size);

  String8 preview = event->payload;
  if(preview.size > 256)
  {
    preview = str8_prefix(preview, 256);
  }

  String8 esc_req_id  = lambda_json_escape(arena, event->request_id);
  String8 esc_bucket  = lambda_json_escape(arena, ctx->bucket_name);
  String8 esc_preview = lambda_json_escape(arena, preview);

  String8 response_json = push_str8f(
    arena,
    "{"
    "\"message\":\"Hello from C on AWS Lambda!\","
    "\"version\":\"%s\","
    "\"request_id\":\"%.*s\","
    "\"bucket_name\":\"%.*s\","
    "\"event_bytes\":%llu,"
    "\"event_preview\":\"%.*s\""
    "}",
    BUILD_VERSION_STRING_LITERAL,
    str8_varg(esc_req_id),
    str8_varg(esc_bucket),
    (unsigned long long)event->payload.size,
    str8_varg(esc_preview));

  return lambda_ok(response_json);
}

////////////////////////////////
//~ Entry Point

internal void
entry_point(CmdLine *cmdline)
{
  if(cmd_line_has_flag(cmdline, str8_lit("version")))
  {
    fprintf(stdout, "%s\n", BUILD_TITLE_STRING_LITERAL);
    return;
  }

  const char *bucket_env = getenv("BUCKET_NAME");
  App_Context ctx = {0};
  ctx.bucket_name = (bucket_env != 0 && bucket_env[0] != 0)
    ? str8_cstring((char *)bucket_env)
    : str8_lit("(unset)");

  int exit_code = lambda_run(app_handle_event, &ctx);
  if(exit_code != 0)
  {
    http_shutdown();
    abort_self((U64)exit_code);
  }
}

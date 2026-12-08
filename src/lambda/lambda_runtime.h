#ifndef LAMBDA_RUNTIME_H
#define LAMBDA_RUNTIME_H

////////////////////////////////
//~ Types

typedef struct Lambda_Event Lambda_Event;
struct Lambda_Event
{
  String8 request_id;
  String8 deadline_ms;
  String8 invoked_function_arn;
  String8 trace_id;
  String8 client_context;
  String8 cognito_identity;
  String8 payload;
};

typedef struct Lambda_Result Lambda_Result;
struct Lambda_Result
{
  B32 is_error;
  String8 payload;
  String8 error_type;
  String8 error_message;
};

typedef Lambda_Result Lambda_HandlerFn(Arena *arena, Lambda_Event *event, void *user_data);

////////////////////////////////
//~ Helpers

internal String8 lambda_json_escape(Arena *arena, String8 input);
internal Lambda_Result lambda_ok(String8 json_payload);
internal Lambda_Result lambda_err(String8 error_type, String8 error_message);

////////////////////////////////
//~ Runtime Loop

internal void lambda_post_init_error(String8 runtime_api, String8 error_type, String8 error_message);
internal int  lambda_run(Lambda_HandlerFn *handler, void *user_data);

#endif // LAMBDA_RUNTIME_H

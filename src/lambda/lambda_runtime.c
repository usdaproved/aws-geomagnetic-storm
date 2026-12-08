////////////////////////////////
//~ Helpers

internal String8
lambda_json_escape(Arena *arena, String8 input)
{
  String8List parts = {0};
  U64 chunk_start = 0;
  for(U64 i = 0; i < input.size; i += 1)
  {
    U8 c = input.str[i];
    String8 esc = str8_zero();
    switch(c)
    {
      case '"':  esc = str8_lit("\\\""); break;
      case '\\': esc = str8_lit("\\\\"); break;
      case '\b': esc = str8_lit("\\b");  break;
      case '\f': esc = str8_lit("\\f");  break;
      case '\n': esc = str8_lit("\\n");  break;
      case '\r': esc = str8_lit("\\r");  break;
      case '\t': esc = str8_lit("\\t");  break;
      default:
      {
        if(c < 0x20)
        {
          esc = push_str8f(arena, "\\u%04x", (unsigned int)c);
        }
      }break;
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

internal Lambda_Result
lambda_ok(String8 json_payload)
{
  Lambda_Result r = {0};
  r.is_error = 0;
  r.payload = json_payload;
  return r;
}

internal Lambda_Result
lambda_err(String8 error_type, String8 error_message)
{
  Lambda_Result r = {0};
  r.is_error = 1;
  r.error_type = error_type.size ? error_type : str8_lit("Runtime.HandlerError");
  r.error_message = error_message;
  return r;
}

internal String8
lambda_format_error_json(Arena *arena, String8 error_type, String8 error_message)
{
  String8 esc_type = lambda_json_escape(arena, error_type);
  String8 esc_msg  = lambda_json_escape(arena, error_message);
  return push_str8f(arena, "{\"errorMessage\":\"%.*s\",\"errorType\":\"%.*s\"}",
                    str8_varg(esc_msg), str8_varg(esc_type));
}

////////////////////////////////
//~ Runtime API

internal void
lambda_post_init_error(String8 runtime_api, String8 error_type, String8 error_message)
{
  Temp scratch = scratch_begin(0, 0);
  String8 url = push_str8f(scratch.arena, "http://%.*s/2018-06-01/runtime/init/error", str8_varg(runtime_api));
  String8 body = lambda_format_error_json(scratch.arena, error_type, error_message);

  HTTP_HeaderList headers = {0};
  http_header_list_push(scratch.arena, &headers, str8_lit("Lambda-Runtime-Function-Error-Type"), error_type);

  HTTP_RequestParams req = {0};
  req.method       = HTTP_Method_Post;
  req.url          = url;
  req.headers      = headers;
  req.content_type = str8_lit("application/vnd.aws.lambda.error+json");
  req.body         = body;
  req.timeout_ms   = 5000;

  HTTP_Response resp = http_request(scratch.arena, &req);
  if(resp.error.size > 0)
  {
    fprintf(stderr, "[lambda] failed to post init error: %.*s\n", str8_varg(resp.error));
  }
  scratch_end(scratch);
}

internal int
lambda_run(Lambda_HandlerFn *handler, void *user_data)
{
  // Make stderr line-buffered / unbuffered for immediate CloudWatch output
  setvbuf(stderr, 0, _IONBF, 0);
  setvbuf(stdout, 0, _IONBF, 0);

  const char *api_env = getenv("AWS_LAMBDA_RUNTIME_API");
  if(api_env == 0 || api_env[0] == 0)
  {
    fprintf(stderr, "[lambda] AWS_LAMBDA_RUNTIME_API environment variable is not set.\n");
    return 1;
  }

  String8 runtime_api = str8_cstring((char *)api_env);
  Arena *inv_arena = arena_alloc();

  fprintf(stderr, "[lambda] runtime initialized (api=%.*s, version=%s)\n",
          str8_varg(runtime_api), BUILD_VERSION_STRING_LITERAL);

  for(;;)
  {
    arena_clear(inv_arena);

    //- 1. Poll for next invocation (long-poll: infinite timeout)
    String8 next_url = push_str8f(inv_arena, "http://%.*s/2018-06-01/runtime/invocation/next",
                                  str8_varg(runtime_api));
    HTTP_RequestParams next_req = {0};
    next_req.method     = HTTP_Method_Get;
    next_req.url        = next_url;
    next_req.timeout_ms = 0;

    HTTP_Response next_resp = http_request(inv_arena, &next_req);
    if(next_resp.error.size > 0)
    {
      fprintf(stderr, "[lambda] error polling /invocation/next: %.*s\n", str8_varg(next_resp.error));
      arena_release(inv_arena);
      return 1;
    }
    if(next_resp.code != HTTP_StatusCode_OK)
    {
      fprintf(stderr, "[lambda] unexpected status %u from /invocation/next: %.*s\n",
              next_resp.code, str8_varg(next_resp.body));
      arena_release(inv_arena);
      return 1;
    }

    //- 2. Extract AWS Lambda invocation headers
    Lambda_Event event = {0};
    event.request_id           = http_header_find(&next_resp.headers, str8_lit("Lambda-Runtime-Aws-Request-Id"));
    event.deadline_ms          = http_header_find(&next_resp.headers, str8_lit("Lambda-Runtime-Deadline-Ms"));
    event.invoked_function_arn = http_header_find(&next_resp.headers, str8_lit("Lambda-Runtime-Invoked-Function-Arn"));
    event.trace_id             = http_header_find(&next_resp.headers, str8_lit("Lambda-Runtime-Trace-Id"));
    event.client_context       = http_header_find(&next_resp.headers, str8_lit("Lambda-Runtime-Client-Context"));
    event.cognito_identity     = http_header_find(&next_resp.headers, str8_lit("Lambda-Runtime-Cognito-Identity"));
    event.payload              = next_resp.body;

    if(event.request_id.size == 0)
    {
      fprintf(stderr, "[lambda] missing Lambda-Runtime-Aws-Request-Id header\n");
      continue;
    }

    if(event.trace_id.size > 0)
    {
      String8 trace_cstr = push_str8_copy(inv_arena, event.trace_id);
      setenv("_X_AMZN_TRACE_ID", (const char *)trace_cstr.str, 1);
    }
    else
    {
      unsetenv("_X_AMZN_TRACE_ID");
    }

    //- 3. Invoke user handler
    Lambda_Result result = handler(inv_arena, &event, user_data);

    //- 4. Post response or error back to Runtime API
    if(!result.is_error)
    {
      String8 resp_url = push_str8f(inv_arena, "http://%.*s/2018-06-01/runtime/invocation/%.*s/response",
                                    str8_varg(runtime_api), str8_varg(event.request_id));
      HTTP_RequestParams post_req = {0};
      post_req.method       = HTTP_Method_Post;
      post_req.url          = resp_url;
      post_req.content_type = str8_lit("application/json");
      post_req.body         = result.payload.size ? result.payload : str8_lit("{}");
      post_req.timeout_ms   = 0;

      HTTP_Response post_resp = http_request(inv_arena, &post_req);
      if(post_resp.error.size > 0 || http_status_kind_from_code(post_resp.code) != HTTP_StatusKind_Successful)
      {
        fprintf(stderr, "[lambda] failed to post response for %.*s (code=%u, err=%.*s)\n",
                str8_varg(event.request_id), post_resp.code, str8_varg(post_resp.error));
      }
    }
    else
    {
      String8 err_url = push_str8f(inv_arena, "http://%.*s/2018-06-01/runtime/invocation/%.*s/error",
                                   str8_varg(runtime_api), str8_varg(event.request_id));
      String8 err_type = result.error_type.size ? result.error_type : str8_lit("Runtime.HandlerError");
      String8 err_body = lambda_format_error_json(inv_arena, err_type, result.error_message);

      HTTP_HeaderList headers = {0};
      http_header_list_push(inv_arena, &headers, str8_lit("Lambda-Runtime-Function-Error-Type"), err_type);

      HTTP_RequestParams post_req = {0};
      post_req.method       = HTTP_Method_Post;
      post_req.url          = err_url;
      post_req.headers      = headers;
      post_req.content_type = str8_lit("application/vnd.aws.lambda.error+json");
      post_req.body         = err_body;
      post_req.timeout_ms   = 0;

      HTTP_Response post_resp = http_request(inv_arena, &post_req);
      if(post_resp.error.size > 0 || http_status_kind_from_code(post_resp.code) != HTTP_StatusKind_Successful)
      {
        fprintf(stderr, "[lambda] failed to post error for %.*s (code=%u, err=%.*s)\n",
                str8_varg(event.request_id), post_resp.code, str8_varg(post_resp.error));
      }
    }
  }

  arena_release(inv_arena);
  return 0;
}

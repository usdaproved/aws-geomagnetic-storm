#ifndef AWS_S3_H
#define AWS_S3_H

////////////////////////////////
//~ Types

typedef struct AWS_S3_Config AWS_S3_Config;
struct AWS_S3_Config
{
  String8 bucket;
  String8 region;
  String8 access_key_id;
  String8 secret_access_key;
  String8 session_token;
  String8 endpoint_url; // Optional override for local mock S3 (e.g. "http://127.0.0.1:4566")
  U64 timeout_ms;
};

typedef enum AWS_S3_PutCondition
{
  AWS_S3_PutCondition_None,
  AWS_S3_PutCondition_IfMatch,
  AWS_S3_PutCondition_IfNoneMatchAny,
}
AWS_S3_PutCondition;

typedef struct AWS_S3_GetResult AWS_S3_GetResult;
struct AWS_S3_GetResult
{
  B32 ok;
  B32 found;
  HTTP_StatusCode status_code;
  String8 etag;
  String8 body;
  String8 error;
};

typedef struct AWS_S3_PutResult AWS_S3_PutResult;
struct AWS_S3_PutResult
{
  B32 ok;
  B32 precondition_failed;
  HTTP_StatusCode status_code;
  String8 etag;
  String8 error;
};

////////////////////////////////
//~ Helpers & Operations

internal AWS_S3_Config   aws_s3_config_from_env(Arena *arena);
internal AWS_S3_GetResult aws_s3_get_object(Arena *arena, AWS_S3_Config *cfg, String8 key);
internal AWS_S3_PutResult aws_s3_put_object(Arena *arena,
                                            AWS_S3_Config *cfg,
                                            String8 key,
                                            String8 data,
                                            String8 content_type,
                                            AWS_S3_PutCondition cond,
                                            String8 expected_etag);

#endif // AWS_S3_H

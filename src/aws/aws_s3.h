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

typedef struct AWS_S3_MetaHeader AWS_S3_MetaHeader;
struct AWS_S3_MetaHeader
{
  String8 name_lower; // e.g. "x-amz-meta-generation"
  String8 value;
};

typedef struct AWS_S3_GetResult AWS_S3_GetResult;
struct AWS_S3_GetResult
{
  B32 ok;
  B32 found;
  HTTP_StatusCode status_code;
  String8 etag;
  String8 meta_generation;
  String8 meta_compacted_at;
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

typedef struct AWS_S3_ListResult AWS_S3_ListResult;
struct AWS_S3_ListResult
{
  B32 ok;
  HTTP_StatusCode status_code;
  String8 *keys;
  U64 key_count;
  String8 error;
};

typedef struct AWS_S3_DeleteResult AWS_S3_DeleteResult;
struct AWS_S3_DeleteResult
{
  B32 ok;
  HTTP_StatusCode status_code;
  U64 deleted_count;
  String8 error;
};

////////////////////////////////
//~ Helpers & Operations

internal AWS_S3_Config      aws_s3_config_from_env(Arena *arena);
internal AWS_S3_GetResult   aws_s3_get_object(Arena *arena, AWS_S3_Config *cfg, String8 key);
internal AWS_S3_PutResult   aws_s3_put_object(Arena *arena,
                                              AWS_S3_Config *cfg,
                                              String8 key,
                                              String8 data,
                                              String8 precomputed_sha256_hex,
                                              String8 content_type,
                                              AWS_S3_PutCondition cond,
                                              String8 expected_etag,
                                              AWS_S3_MetaHeader *meta_headers,
                                              U64 meta_count);
internal AWS_S3_ListResult  aws_s3_list_objects_v2(Arena *arena, AWS_S3_Config *cfg, String8 prefix);
internal AWS_S3_DeleteResult aws_s3_delete_objects(Arena *arena, AWS_S3_Config *cfg, String8 *keys, U64 key_count);

#endif // AWS_S3_H

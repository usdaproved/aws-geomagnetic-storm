#ifndef HTTP_H
#define HTTP_H

////////////////////////////////
//~ Status Codes

typedef enum HTTP_StatusKind
{
  HTTP_StatusKind_Null,
  HTTP_StatusKind_Informational,
  HTTP_StatusKind_Successful,
  HTTP_StatusKind_Redirection,
  HTTP_StatusKind_ClientError,
  HTTP_StatusKind_ServerError,
  HTTP_StatusKind_COUNT
}
HTTP_StatusKind;

typedef U32 HTTP_StatusCode;
typedef enum HTTP_StatusCodeEnum
{
  //- informational
  HTTP_StatusCode_FirstInformational = 100,
  HTTP_StatusCode_LastInformational  = 199,
  HTTP_StatusCode_Continue           = 100,

  //- successful
  HTTP_StatusCode_FirstSuccessful    = 200,
  HTTP_StatusCode_LastSuccessful     = 299,
  HTTP_StatusCode_OK                 = 200,
  HTTP_StatusCode_Created            = 201,
  HTTP_StatusCode_Accepted           = 202,
  HTTP_StatusCode_NoContent          = 204,

  //- redirection
  HTTP_StatusCode_FirstRedirection   = 300,
  HTTP_StatusCode_LastRedirection    = 399,
  HTTP_StatusCode_MovedPermanently   = 301,
  HTTP_StatusCode_Found              = 302,
  HTTP_StatusCode_SeeOther           = 303,
  HTTP_StatusCode_NotModified        = 304,
  HTTP_StatusCode_TemporaryRedirect  = 307,
  HTTP_StatusCode_PermanentRedirect  = 308,

  //- client error
  HTTP_StatusCode_FirstClientError   = 400,
  HTTP_StatusCode_LastClientError    = 499,
  HTTP_StatusCode_BadRequest         = 400,
  HTTP_StatusCode_Unauthorized       = 401,
  HTTP_StatusCode_Forbidden          = 403,
  HTTP_StatusCode_NotFound           = 404,
  HTTP_StatusCode_MethodNotAllowed   = 405,
  HTTP_StatusCode_RequestTimeout     = 408,
  HTTP_StatusCode_Conflict           = 409,
  HTTP_StatusCode_PayloadTooLarge    = 413,
  HTTP_StatusCode_TooManyRequests    = 429,

  //- server error
  HTTP_StatusCode_FirstServerError   = 500,
  HTTP_StatusCode_LastServerError    = 599,
  HTTP_StatusCode_InternalServerError = 500,
  HTTP_StatusCode_BadGateway         = 502,
  HTTP_StatusCode_ServiceUnavailable = 503,
  HTTP_StatusCode_GatewayTimeout     = 504,
}
HTTP_StatusCodeEnum;

////////////////////////////////
//~ Method Kinds

typedef enum HTTP_Method
{
  HTTP_Method_Get,
  HTTP_Method_Head,
  HTTP_Method_Post,
  HTTP_Method_Put,
  HTTP_Method_Delete,
  HTTP_Method_Options,
  HTTP_Method_Patch,
  HTTP_Method_COUNT
}
HTTP_Method;

////////////////////////////////
//~ Headers

typedef struct HTTP_Header HTTP_Header;
struct HTTP_Header
{
  HTTP_Header *next;
  String8 name;
  String8 value;
};

typedef struct HTTP_HeaderList HTTP_HeaderList;
struct HTTP_HeaderList
{
  HTTP_Header *first;
  HTTP_Header *last;
  U64 count;
};

////////////////////////////////
//~ Request / Response Types

typedef struct HTTP_RequestParams HTTP_RequestParams;
struct HTTP_RequestParams
{
  HTTP_Method method;
  String8 url;
  HTTP_HeaderList headers;
  String8 body;
  String8 user_agent;
  String8 content_type;
  U64 timeout_ms;
  U64 connect_timeout_ms;
  B32 follow_redirects;
};

typedef struct HTTP_Response HTTP_Response;
struct HTTP_Response
{
  HTTP_StatusCode code;
  HTTP_HeaderList headers;
  String8 body;
  String8 error;
};

////////////////////////////////
//~ Helpers

internal HTTP_StatusKind http_status_kind_from_code(HTTP_StatusCode code);
internal void http_header_list_push(Arena *arena, HTTP_HeaderList *list, String8 name, String8 value);
internal String8 http_header_find(HTTP_HeaderList *list, String8 name);

////////////////////////////////
//~ Backend Layer Calls

internal void http_init(void);
internal void http_shutdown(void);
internal HTTP_Response http_request(Arena *arena, HTTP_RequestParams *params);

#endif // HTTP_H

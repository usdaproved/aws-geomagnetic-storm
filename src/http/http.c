////////////////////////////////
//~ Helpers

internal HTTP_StatusKind
http_status_kind_from_code(HTTP_StatusCode code)
{
  HTTP_StatusKind kind = HTTP_StatusKind_Null;
  if(0){}
  else if(HTTP_StatusCode_FirstInformational <= code && code <= HTTP_StatusCode_LastInformational) { kind = HTTP_StatusKind_Informational; }
  else if(HTTP_StatusCode_FirstSuccessful    <= code && code <= HTTP_StatusCode_LastSuccessful)    { kind = HTTP_StatusKind_Successful; }
  else if(HTTP_StatusCode_FirstRedirection   <= code && code <= HTTP_StatusCode_LastRedirection)   { kind = HTTP_StatusKind_Redirection; }
  else if(HTTP_StatusCode_FirstClientError   <= code && code <= HTTP_StatusCode_LastClientError)   { kind = HTTP_StatusKind_ClientError; }
  else if(HTTP_StatusCode_FirstServerError   <= code && code <= HTTP_StatusCode_LastServerError)   { kind = HTTP_StatusKind_ServerError; }
  return kind;
}

internal void
http_header_list_push(Arena *arena, HTTP_HeaderList *list, String8 name, String8 value)
{
  HTTP_Header *node = push_array(arena, HTTP_Header, 1);
  node->name  = push_str8_copy(arena, name);
  node->value = push_str8_copy(arena, value);
  SLLQueuePush(list->first, list->last, node);
  list->count += 1;
}

internal String8
http_header_find(HTTP_HeaderList *list, String8 name)
{
  String8 result = str8_zero();
  for(HTTP_Header *h = list->first; h != 0; h = h->next)
  {
    if(str8_match(h->name, name, StringMatchFlag_CaseInsensitive))
    {
      result = h->value;
      break;
    }
  }
  return result;
}

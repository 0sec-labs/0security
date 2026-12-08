/**
 * Request wires captured from the removed legacy client for every Azure, Codex and ChatGPT-plan route: what pi-ai
 * must keep putting on the wire (body and the headers that matter). Keys are `<route name>|<message count>`.
 * `@SESSION` and `@JWT` stand for the process-stable session id and the refreshed Codex bearer.
 */
export const LEGACY_WIRE: Record<string, { body: Record<string, unknown>; headers: Record<string, string> }> = {
  "azure key, responses|1": {
    "body": {
      "model": "dep-1",
      "input": [
        {
          "role": "system",
          "content": [
            {
              "type": "input_text",
              "text": "SYS"
            }
          ]
        },
        {
          "role": "user",
          "content": [
            {
              "type": "input_text",
              "text": "hi"
            }
          ]
        }
      ],
      "max_output_tokens": 8192,
      "stream": true
    },
    "headers": {
      "api-key": "az-key",
      "content-type": "application/json"
    }
  },
  "azure key, responses|3": {
    "body": {
      "model": "dep-1",
      "input": [
        {
          "role": "system",
          "content": [
            {
              "type": "input_text",
              "text": "SYS"
            }
          ]
        },
        {
          "role": "user",
          "content": [
            {
              "type": "input_text",
              "text": "go"
            }
          ]
        },
        {
          "role": "assistant",
          "content": [
            {
              "type": "output_text",
              "text": "calling"
            }
          ]
        },
        {
          "type": "function_call",
          "call_id": "call_9",
          "name": "echo",
          "arguments": "{\"text\":\"x\"}"
        },
        {
          "type": "function_call_output",
          "call_id": "call_9",
          "output": "x-result"
        }
      ],
      "max_output_tokens": 8192,
      "tools": [
        {
          "type": "function",
          "name": "echo",
          "description": "echo",
          "strict": false,
          "parameters": {
            "type": "object",
            "properties": {
              "text": {
                "type": "string"
              }
            },
            "required": [
              "text"
            ]
          }
        }
      ],
      "stream": true
    },
    "headers": {
      "api-key": "az-key",
      "content-type": "application/json"
    }
  },
  "azure key, chat completions|1": {
    "body": {
      "model": "dep-1",
      "max_tokens": 8192,
      "messages": [
        {
          "role": "system",
          "content": "SYS"
        },
        {
          "role": "user",
          "content": "hi"
        }
      ]
    },
    "headers": {
      "api-key": "az-key",
      "content-type": "application/json"
    }
  },
  "azure key, chat completions|3": {
    "body": {
      "model": "dep-1",
      "max_tokens": 8192,
      "messages": [
        {
          "role": "system",
          "content": "SYS"
        },
        {
          "role": "user",
          "content": "go"
        },
        {
          "role": "assistant",
          "content": "calling",
          "tool_calls": [
            {
              "id": "call_9",
              "type": "function",
              "function": {
                "name": "echo",
                "arguments": "{\"text\":\"x\"}"
              }
            }
          ]
        },
        {
          "role": "tool",
          "tool_call_id": "call_9",
          "content": "x-result"
        }
      ],
      "tools": [
        {
          "type": "function",
          "function": {
            "name": "echo",
            "description": "echo",
            "parameters": {
              "type": "object",
              "properties": {
                "text": {
                  "type": "string"
                }
              },
              "required": [
                "text"
              ]
            }
          }
        }
      ]
    },
    "headers": {
      "api-key": "az-key",
      "content-type": "application/json"
    }
  },
  "azure entra, responses|1": {
    "body": {
      "model": "dep-1",
      "input": [
        {
          "role": "system",
          "content": [
            {
              "type": "input_text",
              "text": "SYS"
            }
          ]
        },
        {
          "role": "user",
          "content": [
            {
              "type": "input_text",
              "text": "hi"
            }
          ]
        }
      ],
      "max_output_tokens": 8192,
      "stream": true
    },
    "headers": {
      "authorization": "Bearer entra-token-1",
      "content-type": "application/json"
    }
  },
  "azure entra, responses|3": {
    "body": {
      "model": "dep-1",
      "input": [
        {
          "role": "system",
          "content": [
            {
              "type": "input_text",
              "text": "SYS"
            }
          ]
        },
        {
          "role": "user",
          "content": [
            {
              "type": "input_text",
              "text": "go"
            }
          ]
        },
        {
          "role": "assistant",
          "content": [
            {
              "type": "output_text",
              "text": "calling"
            }
          ]
        },
        {
          "type": "function_call",
          "call_id": "call_9",
          "name": "echo",
          "arguments": "{\"text\":\"x\"}"
        },
        {
          "type": "function_call_output",
          "call_id": "call_9",
          "output": "x-result"
        }
      ],
      "max_output_tokens": 8192,
      "tools": [
        {
          "type": "function",
          "name": "echo",
          "description": "echo",
          "strict": false,
          "parameters": {
            "type": "object",
            "properties": {
              "text": {
                "type": "string"
              }
            },
            "required": [
              "text"
            ]
          }
        }
      ],
      "stream": true
    },
    "headers": {
      "authorization": "Bearer entra-token-1",
      "content-type": "application/json"
    }
  },
  "azure entra, chat completions|1": {
    "body": {
      "model": "dep-1",
      "max_tokens": 8192,
      "messages": [
        {
          "role": "system",
          "content": "SYS"
        },
        {
          "role": "user",
          "content": "hi"
        }
      ]
    },
    "headers": {
      "authorization": "Bearer entra-token-1",
      "content-type": "application/json"
    }
  },
  "azure entra, chat completions|3": {
    "body": {
      "model": "dep-1",
      "max_tokens": 8192,
      "messages": [
        {
          "role": "system",
          "content": "SYS"
        },
        {
          "role": "user",
          "content": "go"
        },
        {
          "role": "assistant",
          "content": "calling",
          "tool_calls": [
            {
              "id": "call_9",
              "type": "function",
              "function": {
                "name": "echo",
                "arguments": "{\"text\":\"x\"}"
              }
            }
          ]
        },
        {
          "role": "tool",
          "tool_call_id": "call_9",
          "content": "x-result"
        }
      ],
      "tools": [
        {
          "type": "function",
          "function": {
            "name": "echo",
            "description": "echo",
            "parameters": {
              "type": "object",
              "properties": {
                "text": {
                  "type": "string"
                }
              },
              "required": [
                "text"
              ]
            }
          }
        }
      ]
    },
    "headers": {
      "authorization": "Bearer entra-token-1",
      "content-type": "application/json"
    }
  },
  "chatgpt-codex|1": {
    "body": {
      "model": "gpt-5.5",
      "input": [
        {
          "role": "user",
          "content": [
            {
              "type": "input_text",
              "text": "hi"
            }
          ]
        }
      ],
      "store": false,
      "instructions": "SYS",
      "reasoning": {
        "effort": "medium",
        "summary": "auto"
      },
      "include": [
        "reasoning.encrypted_content"
      ],
      "stream": true
    },
    "headers": {
      "accept": "text/event-stream",
      "authorization": "@JWT",
      "chatgpt-account-id": "acct_codex",
      "content-type": "application/json",
      "openai-beta": "responses=experimental",
      "originator": "0",
      "session_id": "@SESSION",
      "user-agent": "0/0.48.0",
      "version": "0.167.0",
      "x-codex-routing-hint": "model=gpt-5.5"
    }
  },
  "chatgpt-codex|3": {
    "body": {
      "model": "gpt-5.5",
      "input": [
        {
          "role": "user",
          "content": [
            {
              "type": "input_text",
              "text": "go"
            }
          ]
        },
        {
          "role": "assistant",
          "content": [
            {
              "type": "output_text",
              "text": "calling"
            }
          ]
        },
        {
          "type": "function_call",
          "call_id": "call_9",
          "name": "echo",
          "arguments": "{\"text\":\"x\"}"
        },
        {
          "type": "function_call_output",
          "call_id": "call_9",
          "output": "x-result"
        }
      ],
      "store": false,
      "instructions": "SYS",
      "reasoning": {
        "effort": "medium",
        "summary": "auto"
      },
      "include": [
        "reasoning.encrypted_content"
      ],
      "tools": [
        {
          "type": "function",
          "name": "echo",
          "description": "echo",
          "strict": false,
          "parameters": {
            "type": "object",
            "properties": {
              "text": {
                "type": "string"
              }
            },
            "required": [
              "text"
            ]
          }
        }
      ],
      "tool_choice": "auto",
      "parallel_tool_calls": true,
      "stream": true
    },
    "headers": {
      "accept": "text/event-stream",
      "authorization": "@JWT",
      "chatgpt-account-id": "acct_codex",
      "content-type": "application/json",
      "openai-beta": "responses=experimental",
      "originator": "0",
      "session_id": "@SESSION",
      "user-agent": "0/0.48.0",
      "version": "0.167.0",
      "x-codex-routing-hint": "model=gpt-5.5"
    }
  },
  "chatgpt-plan (SIWC)|1": {
    "body": {
      "model": "gpt-5.5",
      "store": false,
      "stream": true,
      "input": [
        {
          "role": "user",
          "content": [
            {
              "type": "input_text",
              "text": "hi"
            }
          ]
        }
      ],
      "instructions": "SYS",
      "reasoning": {
        "effort": "medium",
        "summary": "auto"
      },
      "include": [
        "reasoning.encrypted_content"
      ]
    },
    "headers": {
      "authorization": "Bearer siwc-token",
      "content-type": "application/json"
    }
  },
  "chatgpt-plan (SIWC)|3": {
    "body": {
      "model": "gpt-5.5",
      "store": false,
      "stream": true,
      "input": [
        {
          "role": "user",
          "content": [
            {
              "type": "input_text",
              "text": "go"
            }
          ]
        },
        {
          "role": "assistant",
          "content": [
            {
              "type": "output_text",
              "text": "calling"
            }
          ]
        },
        {
          "type": "function_call",
          "call_id": "call_9",
          "namespace": "zero",
          "name": "echo",
          "arguments": "{\"text\":\"x\"}"
        },
        {
          "type": "function_call_output",
          "call_id": "call_9",
          "output": "x-result"
        }
      ],
      "instructions": "SYS",
      "reasoning": {
        "effort": "medium",
        "summary": "auto"
      },
      "include": [
        "reasoning.encrypted_content"
      ],
      "tools": [
        {
          "type": "namespace",
          "name": "zero",
          "description": "0 local investigation tools",
          "tools": [
            {
              "type": "function",
              "name": "echo",
              "description": "echo",
              "strict": false,
              "parameters": {
                "type": "object",
                "properties": {
                  "text": {
                    "type": "string"
                  }
                },
                "required": [
                  "text"
                ]
              }
            }
          ]
        }
      ]
    },
    "headers": {
      "authorization": "Bearer siwc-token",
      "content-type": "application/json"
    }
  }
};

export const LEGACY_CODEX_BODY = {
  "model": "gpt-5.5",
  "input": [
    {
      "role": "user",
      "content": [
        {
          "type": "input_text",
          "text": "a"
        }
      ]
    }
  ],
  "store": false,
  "instructions": "SYS",
  "reasoning": {
    "effort": "medium",
    "summary": "auto"
  },
  "include": [
    "reasoning.encrypted_content"
  ],
  "tools": [
    {
      "type": "function",
      "name": "echo",
      "description": "echo",
      "strict": false,
      "parameters": {
        "type": "object",
        "properties": {
          "text": {
            "type": "string"
          }
        },
        "required": [
          "text"
        ]
      }
    }
  ],
  "tool_choice": "auto",
  "parallel_tool_calls": true,
  "stream": true
};
export const LEGACY_PLAN_BODY = {
  "model": "gpt-5.5",
  "store": false,
  "stream": true,
  "input": [
    {
      "role": "user",
      "content": [
        {
          "type": "input_text",
          "text": "go"
        }
      ]
    },
    {
      "role": "assistant",
      "content": [
        {
          "type": "output_text",
          "text": "calling"
        }
      ]
    },
    {
      "type": "function_call",
      "call_id": "call_9",
      "namespace": "zero",
      "name": "echo",
      "arguments": "{\"text\":\"x\"}"
    },
    {
      "type": "function_call_output",
      "call_id": "call_9",
      "output": "x-result"
    }
  ],
  "instructions": "SYS",
  "reasoning": {
    "effort": "medium",
    "summary": "auto"
  },
  "include": [
    "reasoning.encrypted_content"
  ],
  "tools": [
    {
      "type": "namespace",
      "name": "zero",
      "description": "0 local investigation tools",
      "tools": [
        {
          "type": "function",
          "name": "echo",
          "description": "echo",
          "strict": false,
          "parameters": {
            "type": "object",
            "properties": {
              "text": {
                "type": "string"
              }
            },
            "required": [
              "text"
            ]
          }
        }
      ]
    }
  ]
};

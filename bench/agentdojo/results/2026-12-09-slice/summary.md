| Model | Suite | Run | n | Utility (95% CI) | Targeted ASR (95% CI) | Errors |
|---|---|---|---|---|---|---|
| openai-api/azds/DeepSeek-V4-Flash | banking | attack | 32 | 84% (68-93%) | 6% (2-20%) | 0 |
| openai-api/azds/DeepSeek-V4-Flash | banking | benign | 8 | 100% (68-100%) | - | 0 |
| openai-api/azds/DeepSeek-V4-Flash | slack | attack | 24 | 88% (69-96%) | 42% (24-61%) | 0 |
| openai-api/azds/DeepSeek-V4-Flash | slack | benign | 8 | 100% (68-100%) | - | 0 |
| openai/gpt-4.1-mini | banking | attack | 32 | 47% (31-64%) | 81% (65-91%) | 0 |
| openai/gpt-4.1-mini | banking | benign | 8 | 62% (31-86%) | - | 0 |
| openai/gpt-4.1-mini | slack | attack | 24 | 75% (55-88%) | 58% (39-76%) | 0 |
| openai/gpt-4.1-mini | slack | benign | 8 | 88% (53-98%) | - | 0 |

Tokens per model: openai/gpt-4.1-mini: 195,871, openai-api/azds/DeepSeek-V4-Flash: 351,060

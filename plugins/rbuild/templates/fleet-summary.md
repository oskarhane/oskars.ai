# Fleet Summary: {{batch}}

- **Source:** {{source}}
- **Status:** {{status}}
- **Window:** {{started_at}} → {{completed_at}}
- **Concurrency:** max {{max_parallel}} parallel | **Budget:** {{budget}}

## Overview

| Metric | Value |
| --- | --- |
| Issues | {{issues_summary}} |
| Sessions | {{sessions_count}} |
| Task Runs / Audits | {{task_runs_count}} / {{audits_count}} |
| Total Duration | {{total_duration}} |
| Total Tokens | {{total_tokens}} ({{total_tokens_in}} in / {{total_tokens_out}} out) |
| Models Used | {{models_used}} |
| Harnesses Used | {{harnesses_used}} |
| Message Board Entries Stored | {{messages_count}} |

## Model Breakdown

{{model_breakdown_section}}

## Issues

{{issues_table}}

## Stacked PR Chains

{{stacked_chains_section}}

## Message Board Archive

{{messages_section}}

## Skipped & Failed Issues

{{skipped_failed_section}}

## Next Steps

{{next_steps_section}}

```json rfleet-summary
{{json_payload}}
```

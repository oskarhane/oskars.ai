# rbuild Summary: {{slug}}

- **Track:** `{{track}}` | **Stage:** `{{stage}}` | **Status:** `{{status}}`
- **Branch:** `{{branch}}` → `{{base_branch}}`
- **PR:** {{pr_display}} | **CI:** `{{ci_status}}`
- **Paths:** worktree `{{worktree}}` · vault `{{feature_vault}}`

## Overview

| Metric | Value |
| --- | --- |
| Task Runs / Audits | {{task_runs_count}} / {{audits_count}} |
| Total Duration | {{total_duration}} |
| Total Tokens | {{total_tokens}} ({{total_tokens_in}} in / {{total_tokens_out}} out) |
| Models Used | {{models_used}} |
| Harnesses Used | {{harnesses_used}} |
| Message Board / Scripts | {{messages_count}} / {{scripts_count}} |

## Key Decisions

{{decisions_section}}

## Verification & Audits

{{audits_section}}

## Code Mode Scripts

{{scripts_section}}

## Next Steps

{{next_steps_section}}

```json rbuild-summary
{{json_payload}}
```

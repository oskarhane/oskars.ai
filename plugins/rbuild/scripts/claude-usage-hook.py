#!/usr/bin/env python3
import json
import os
import sys


def fold_usage(usage):
    tokens_in = int(usage.get("input_tokens") or 0)
    tokens_in += int(usage.get("cache_creation_input_tokens") or 0)
    tokens_in += int(usage.get("cache_read_input_tokens") or 0)
    tokens_out = int(usage.get("output_tokens") or 0)
    cache_read = int(usage.get("cache_read_input_tokens") or 0)
    cache_write = int(usage.get("cache_creation_input_tokens") or 0)
    return tokens_in, tokens_out, cache_read, cache_write


def sum_transcript(path):
    tokens_in = 0
    tokens_out = 0
    cache_read = 0
    cache_write = 0
    seen = set()
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if obj.get("type") != "assistant":
                continue
            msg = obj.get("message") or {}
            if msg.get("model") == "<synthetic>":
                continue
            mid = msg.get("id")
            if mid is not None:
                if mid in seen:
                    continue
                seen.add(mid)
            line_in, line_out, line_read, line_write = fold_usage(msg.get("usage") or {})
            tokens_in += line_in
            tokens_out += line_out
            cache_read += line_read
            cache_write += line_write
    return tokens_in, tokens_out, cache_read, cache_write


def find_transcript(agent_id, transcript_path):
    if agent_id and transcript_path:
        name = f"agent-{agent_id}.jsonl"
        base = os.path.dirname(os.path.abspath(transcript_path))
        for candidate in (os.path.join(base, "subagents", name), os.path.join(base, name)):
            if os.path.isfile(candidate):
                return candidate
    return None


def resolve_usage(agent_id, transcript_path, usage):
    if usage.get("input_tokens") is not None:
        result = fold_usage(usage)
        if result[0] or result[1]:
            return result
    transcript = find_transcript(agent_id, transcript_path)
    if transcript:
        result = sum_transcript(transcript)
        if result[0] or result[1]:
            return result
    return None


def main():
    try:
        payload = json.loads(sys.stdin.read() or "{}")
    except Exception:
        return 0
    if not isinstance(payload, dict) or payload.get("tool_name") != "Task":
        return 0
    resp = payload.get("tool_response")
    if not isinstance(resp, dict):
        resp = {}
    usage = resp.get("usage")
    if not isinstance(usage, dict):
        usage = {}
    measured = resolve_usage(resp.get("agentId"), payload.get("transcript_path"), usage)
    if measured is None:
        return 0
    tokens_in, tokens_out, cache_read, cache_write = measured
    line = f"rbuild subagent usage: tokens_in={tokens_in} tokens_out={tokens_out} cache_read={cache_read} cache_write={cache_write}"
    duration = resp.get("totalDurationMs") or payload.get("duration_ms")
    if duration is not None:
        line += f" duration_ms={int(duration)}"
    if resp.get("resolvedModel"):
        line += f" model={resp['resolvedModel']}"
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": line}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())

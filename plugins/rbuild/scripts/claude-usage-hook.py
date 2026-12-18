#!/usr/bin/env python3
import glob
import json
import os
import sys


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
            usage = msg.get("usage") or {}
            tokens_in += int(usage.get("input_tokens") or 0)
            tokens_in += int(usage.get("cache_creation_input_tokens") or 0)
            tokens_in += int(usage.get("cache_read_input_tokens") or 0)
            tokens_out += int(usage.get("output_tokens") or 0)
            cache_read += int(usage.get("cache_read_input_tokens") or 0)
            cache_write += int(usage.get("cache_creation_input_tokens") or 0)
    return tokens_in, tokens_out, cache_read, cache_write


def find_transcript(agent_id, transcript_path, cwd):
    if agent_id:
        name = f"agent-{agent_id}.jsonl"
        if transcript_path:
            base = os.path.dirname(os.path.abspath(transcript_path))
            for candidate in (os.path.join(base, "subagents", name), os.path.join(base, name)):
                if os.path.isfile(candidate):
                    return candidate
        if cwd:
            munged = cwd.replace("/", "-").replace(".", "-").replace("_", "-")
            for pattern in (
                os.path.expanduser(f"~/.claude/projects/{munged}/**/{name}"),
                os.path.expanduser(f"~/.claude/projects/**/{name}"),
            ):
                for candidate in glob.glob(pattern, recursive=True):
                    if os.path.isfile(candidate):
                        return candidate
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
    transcript = find_transcript(resp.get("agentId"), payload.get("transcript_path"), payload.get("cwd"))
    if transcript:
        tokens_in, tokens_out, cache_read, cache_write = sum_transcript(transcript)
    elif usage.get("input_tokens") is not None:
        tokens_in = int(usage.get("input_tokens") or 0)
        tokens_in += int(usage.get("cache_creation_input_tokens") or 0)
        tokens_in += int(usage.get("cache_read_input_tokens") or 0)
        tokens_out = int(usage.get("output_tokens") or 0)
        cache_read = int(usage.get("cache_read_input_tokens") or 0)
        cache_write = int(usage.get("cache_creation_input_tokens") or 0)
    else:
        tokens_in = tokens_out = None
    if tokens_in is None or (tokens_in == 0 and tokens_out == 0):
        return 0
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

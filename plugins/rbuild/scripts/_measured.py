TOKEN_METRIC_FIELDS = ("tokens_in", "tokens_out", "cache_read", "cache_write")

TOKEN_FLAG_KEYS = tuple((f"--{field.replace('_', '-')}", field) for field in TOKEN_METRIC_FIELDS)


def coerce_measured(mapping):
    measured = {}
    for field in TOKEN_METRIC_FIELDS:
        value = mapping.get(field)
        if value is not None:
            measured[field] = max(0, int(value))
    return measured


def format_int(n):
    return f"{int(n or 0):,}"


def format_duration(ms):
    total_ms = max(0, int(ms or 0))
    if total_ms == 0:
        return "0s"
    if total_ms < 1000:
        return f"{total_ms}ms"
    secs = round(total_ms / 1000)
    hours, rem = divmod(secs, 3600)
    mins, secs = divmod(rem, 60)
    if hours:
        return f"{hours}h {mins}m {secs}s"
    if mins:
        return f"{mins}m {secs}s"
    return f"{secs}s"


def format_measured(v):
    return "n/a" if v is None else format_int(v)


def format_measured_pair(a, b, label_a, label_b):
    if a is None and b is None:
        return "n/a (unmeasured)"
    return f"{format_int(add_measured(a, b))} ({format_measured(a)} {label_a} / {format_measured(b)} {label_b})"


def add_measured(a, b):
    return None if a is None and b is None else (a or 0) + (b or 0)


def sum_measured(rows, field):
    values = [r.get(field) for r in rows if r.get(field) is not None]
    return sum(int(v) for v in values) if values else None


def prefer_measured(sources, field):
    for rows in sources:
        total = sum_measured(rows, field)
        if total is not None:
            return total
    return None

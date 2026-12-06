WITH $update AS u
WHERE u.status IN ['pending', 'failed', 'cancelled']
UNWIND u.slugs AS s
MATCH (n:Task {name: s})
SET n.status = u.status
FOREACH (_ IN CASE WHEN u.status = 'cancelled' AND u.reason IS :: STRING NOT NULL AND trim(u.reason) <> '' THEN [1] ELSE [] END |
  SET n.cancel_reason = u.reason)
FOREACH (_ IN CASE WHEN u.status <> 'cancelled' THEN [1] ELSE [] END |
  REMOVE n.cancel_reason)
RETURN n.name AS slug, n.status AS status, n.cancel_reason AS cancel_reason
ORDER BY slug;

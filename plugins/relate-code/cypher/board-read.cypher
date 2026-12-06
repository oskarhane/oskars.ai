WITH $filter AS f
MATCH (m:Message)
WHERE (coalesce(f.include_resolved, false) OR m.resolved = false)
  AND (f.since IS NULL OR f.since = '' OR m.at > f.since)
  AND (f.scope IS NULL OR f.scope = '' OR m.scope = 'global' OR m.scope STARTS WITH f.scope OR f.scope STARTS WITH m.scope)
RETURN m.name AS id, m.category AS category, m.scope AS scope, m.resolved AS resolved, m.text AS text, m.author_task AS author_task, m.at AS at
ORDER BY m.at DESC
LIMIT 40;

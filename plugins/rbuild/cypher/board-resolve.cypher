WITH $resolve AS r
MATCH (m:Message {name: r.id})
WHERE r.by IS :: STRING NOT NULL AND trim(r.by) <> ''
SET m.resolved = true, m.resolved_by = trim(r.by)
RETURN m.name AS id, m.resolved AS resolved, m.resolved_by AS resolved_by;

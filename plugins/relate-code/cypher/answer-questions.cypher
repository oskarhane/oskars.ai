WITH $answers AS items
MATCH (f:Feature)
UNWIND items AS a
MATCH (f)-[:HAS_QUESTION]->(q:Question {name: a.id})
WHERE a.answer IS :: STRING NOT NULL AND trim(a.answer) <> ''
SET q.answer = trim(a.answer), q.status = 'answered'
WITH DISTINCT f, collect(q.name) AS answered_ids
WITH f, answered_ids, COUNT { MATCH (f)-[:HAS_QUESTION]->(oq:Question {status: 'open'}) } AS remaining_open
FOREACH (_ IN CASE WHEN remaining_open = 0 AND f.status = 'waiting_human' THEN [1] ELSE [] END |
  SET f.status = 'active')
RETURN f.slug AS slug, f.status AS status, f.stage AS stage, answered_ids, remaining_open;

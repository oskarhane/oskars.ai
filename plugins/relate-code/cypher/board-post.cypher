WITH $msg AS m
WHERE m.category IN ['gotcha', 'workaround', 'conflict', 'cache', 'script']
  AND m.text IS :: STRING NOT NULL AND trim(m.text) <> '' AND size(trim(m.text)) <= 400
  AND m.author_task IS :: STRING NOT NULL AND trim(m.author_task) <> ''
WITH m,
     trim(m.text) AS body,
     trim(m.author_task) AS author,
     CASE WHEN m.scope IS :: STRING NOT NULL AND trim(m.scope) <> '' THEN trim(m.scope) ELSE 'global' END AS scope,
     CASE WHEN m.durable IS :: BOOLEAN NOT NULL THEN m.durable ELSE false END AS durable
WITH m, body, author, scope, durable,
     COUNT { MATCH (e:Message {resolved: false}) WHERE e.category = m.category AND e.scope = scope AND e.text = body } AS dupes,
     COUNT { MATCH (e:Message) WHERE e.author_task = author } AS by_author
WHERE dupes = 0 AND (author = 'orchestrator' OR by_author < 5)
WITH m, body, author, scope, durable,
     'm-' + author + '-' + toString(by_author + 1) AS msg_id,
     toString(datetime()) AS now
CREATE (msg:Message {
  name: msg_id,
  category: m.category,
  scope: scope,
  resolved: false,
  durable: durable,
  text: body,
  author_task: author,
  at: now
})
WITH msg, author
OPTIONAL MATCH (t:Task {name: author})
FOREACH (_ IN CASE WHEN t IS NOT NULL THEN [1] ELSE [] END |
  CREATE (t)-[:POSTED]->(msg))
RETURN msg.name AS id, msg.category AS category, msg.scope AS scope, msg.resolved AS resolved, msg.durable AS durable, msg.text AS text, msg.author_task AS author_task, msg.at AS at;

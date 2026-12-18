WITH $script AS s
WHERE s.name IS :: STRING NOT NULL AND trim(s.name) =~ '^[a-z0-9][a-z0-9._-]*$'
  AND s.path IS :: STRING NOT NULL AND trim(s.path) <> ''
  AND s.purpose IS :: STRING NOT NULL AND trim(s.purpose) <> ''
  AND s.usage IS :: STRING NOT NULL AND trim(s.usage) <> ''
  AND s.created_by_task IS :: STRING NOT NULL AND trim(s.created_by_task) <> ''
WITH trim(s.name) AS name,
     trim(s.path) AS path,
     left(trim(s.purpose), 160) AS purpose,
     left(trim(s.usage), 240) AS usage,
     trim(s.created_by_task) AS author,
     CASE WHEN s.durable IS :: BOOLEAN NOT NULL THEN s.durable ELSE false END AS durable,
     toString(datetime()) AS now
MERGE (sc:Script {name: name})
ON CREATE SET sc.path = path, sc.purpose = purpose, sc.usage = usage, sc.created_by_task = author, sc.durable = durable, sc.at = now
ON MATCH SET sc.path = path, sc.purpose = purpose, sc.usage = usage, sc.durable = coalesce(sc.durable, false) OR durable, sc.at = now
WITH sc, author
OPTIONAL MATCH (t:Task {name: author})
FOREACH (_ IN CASE WHEN t IS NOT NULL AND sc.created_by_task = author AND NOT EXISTS { MATCH (t)-[:CREATED_SCRIPT]->(sc) } THEN [1] ELSE [] END |
  CREATE (t)-[:CREATED_SCRIPT]->(sc))
RETURN sc.name AS name, sc.path AS path, sc.purpose AS purpose, sc.usage AS usage, sc.created_by_task AS created_by_task, sc.durable AS durable, sc.at AS at;

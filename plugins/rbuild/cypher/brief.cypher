MATCH (n:Task {name: $slug})
OPTIONAL MATCH (d:Design)
WITH n, d,
     COLLECT {
       MATCH (m:Message {resolved: false})
       WITH m,
            CASE
              WHEN any(p IN coalesce(n.paths, []) WHERE p STARTS WITH m.scope OR m.scope STARTS WITH p) THEN 0
              WHEN EXISTS { MATCH (n)-[:DEPENDS_ON*]->(u:Task {name: m.author_task}) } THEN 1
              WHEN m.scope = 'global' THEN 2
              ELSE 9
            END AS rank
       WHERE rank < 9
       WITH m, rank ORDER BY rank, m.at DESC LIMIT 8
       RETURN {id: m.name, category: m.category, scope: m.scope, text: m.text, author_task: m.author_task, at: m.at}
     } AS scoped_messages,
     COUNT { MATCH (m:Message {resolved: false}) } AS total_unresolved
RETURN n.name AS slug,
       n.title AS title,
       n.type AS type,
       n.acceptance AS acceptance,
       n.test_plan AS test_plan,
       n.model_hint AS model_hint,
       n.review_tier AS review_tier,
       coalesce(n.paths, []) AS paths,
       d.destination AS destination,
       coalesce(d.priorities, []) AS priorities,
       COLLECT {
         MATCH (dec:Decision {status: 'active'})
         WHERE (dec)-[:GOVERNS]->(n)
            OR (dec)-[:GOVERNS]->(:Design)
            OR (dec)-[:GOVERNS]->(:FeatureSpec)
            OR (dec)-[:SPAWNS]->(n)
            OR EXISTS { MATCH (dec)-[:SUPERSEDES*]->(old:Decision) WHERE (old)-[:GOVERNS]->(n) OR (old)-[:GOVERNS]->(:Design) OR (old)-[:GOVERNS]->(:FeatureSpec) }
         WITH DISTINCT dec ORDER BY dec.name
         RETURN {id: dec.name, title: dec.title, choice: dec.choice, rationale: dec.rationale}
       } AS decisions,
       COLLECT {
         MATCH (n)-[:INPUT]->(i:Field)
         OPTIONAL MATCH (i)-[:FROM]->(o:Field)<-[:OUTPUT]-(u:Task)
         WITH i, o, u ORDER BY i.key
         RETURN {key: i.key, shape: i.shape, from: o.name, value: o.value}
       } AS inputs,
       COLLECT {
         MATCH (n)-[:OUTPUT]->(f:Field)
         WITH f ORDER BY f.key
         RETURN {key: f.key, shape: f.shape}
       } AS outputs,
       COLLECT {
         MATCH (n)-[:HAS_RUN]->(r:TaskRun)
         WITH r ORDER BY r.attempt DESC LIMIT 1
         WITH r WHERE r.verdict = 'fail'
         UNWIND r.failed_criteria AS c
         RETURN c
       } AS failed_criteria,
       scoped_messages AS messages,
       CASE WHEN total_unresolved > size(scoped_messages) THEN total_unresolved - size(scoped_messages) ELSE 0 END AS other_messages_count,
       COLLECT {
         MATCH (sc:Script)
         WITH sc ORDER BY sc.name
         RETURN {name: sc.name, path: sc.path, purpose: sc.purpose, usage: sc.usage}
       } AS scripts,
       COLLECT {
         MATCH (s:Symbol)
         WITH s ORDER BY s.file, s.symbol
         RETURN {symbol: s.symbol, file: s.file, purpose: s.purpose, by_task: s.by_task}
       } AS symbols;

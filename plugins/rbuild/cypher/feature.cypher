MATCH (f:Feature)
OPTIONAL MATCH (f)-[:HAS_DESIGN]->(d:Design)
OPTIONAL MATCH (f)-[:HAS_SPEC]->(sp:FeatureSpec)
RETURN f.name AS slug,
       f.branch AS branch,
       f.base_branch AS base_branch,
       f.track AS track,
       f.stage AS stage,
       f.status AS status,
       f.pr_url AS pr_url,
       f.pr_number AS pr_number,
       f.ci_status AS ci_status,
       f.external_id AS external_id,
       COLLECT {
         MATCH (f)-[:FROM_INPUT]->(i:Input)
         WITH i ORDER BY i.name
         RETURN {id: i.name, kind: i.kind, source_ref: i.source_ref, raw_text: i.raw_text}
       } AS inputs,
       CASE WHEN d IS NOT NULL THEN {
         id: d.name, destination: d.destination, priorities: d.priorities,
         architecture: d.architecture, constraints: d.constraints, findings: d.findings
       } ELSE null END AS design,
       CASE WHEN sp IS NOT NULL THEN {
         id: sp.name, title: sp.title, in_scope: sp.in_scope, out_of_scope: sp.out_of_scope,
         integration_plan: sp.integration_plan, technologies: sp.technologies,
         test_strategy: sp.test_strategy, benchmark_strategy: sp.benchmark_strategy
       } ELSE null END AS spec,
       COLLECT {
         MATCH (sp)-[:HAS_ACCEPTANCE]->(a:Acceptance)
         WITH a ORDER BY a.name
         RETURN {
           id: a.name, text: a.text, verification_method: a.verification_method,
           tasks: COLLECT { MATCH (t:Task)-[:SATISFIES]->(a) WITH t ORDER BY t.name RETURN {slug: t.name, status: t.status} }
         }
       } AS acceptance,
       COLLECT {
         MATCH (dec:Decision)
         WITH dec ORDER BY dec.name
         RETURN {
           id: dec.name, title: dec.title, choice: dec.choice, rationale: dec.rationale,
           alternatives_ruled_out: dec.alternatives_ruled_out, stage: dec.stage,
           status: dec.status, decided_by: dec.decided_by, at: dec.at
         }
       } AS decisions,
       COLLECT {
         MATCH (f)-[:HAS_AUDIT]->(au:Audit)
         WITH au ORDER BY au.round
         RETURN {
           id: au.name, round: au.round, verdict: au.verdict, tests_passed: au.tests_passed,
           benchmarks_summary: au.benchmarks_summary, blocking_findings: au.blocking_findings,
           model_used: au.model_used, harness_used: au.harness_used, duration_ms: au.duration_ms,
           tokens_in: au.tokens_in, tokens_out: au.tokens_out, cache_read: au.cache_read, cache_write: au.cache_write, at: au.at
         }
       } AS audits,
       COLLECT {
         MATCH (f)-[:HAS_QUESTION]->(q:Question)
         WITH q ORDER BY q.name
         RETURN {id: q.name, text: q.text, options: coalesce(q.options, []), stage: q.stage, status: q.status, answer: q.answer, at: q.at}
       } AS questions;

CREATE (f:Feature {
  name: 'fast-csv-parser',
  branch: 'oskar/fast-csv-parser',
  base_branch: 'main',
  track: 'standard',
  stage: 'execute',
  status: 'active',
  created_at: '2026-12-06T10:00:00Z'
})
CREATE (inp:Input {
  name: 'i-1',
  kind: 'prompt',
  source_ref: 'inline',
  raw_text: 'Replace slow CSV parser with streaming zero-copy parser; prioritize memory footprint and throughput.',
  captured_at: '2026-12-06T10:00:00Z'
})
CREATE (f)-[:FROM_INPUT]->(inp)
CREATE (des:Design {
  name: 'design-1',
  destination: 'Streaming CSV parser processes 1M rows under 32MB RSS with 2x throughput over current parser.',
  priorities: ['memory', 'performance', 'correctness'],
  architecture: 'Single-pass byte scanner yielding row slices without intermediate string arrays. Supports streaming backpressure across arbitrary 64KB chunks while preserving strict RFC 4180 quoting semantics and zero-copy slice reuse across hot parser loops.',
  constraints: 'Must preserve RFC 4180 quoting and existing parseCsv export signature.',
  findings: 'Current parser in src/csv.ts splits whole input string into memory.',
  created_at: '2026-12-06T10:02:00Z'
})
CREATE (f)-[:HAS_DESIGN]->(des)
CREATE (d1:Decision {
  name: 'd-1',
  title: 'Chunked byte scanning over line-split',
  choice: 'Scan UTF-8 Buffer chunks directly with a small state machine.',
  rationale: 'Avoids duplicating the entire file as JS strings; caps RSS independent of file size.',
  alternatives_ruled_out: ['readline line-by-line split', 'third-party papaparse dependency'],
  stage: 'design',
  status: 'active',
  decided_by: 'user',
  at: '2026-12-06T10:02:00Z'
})
CREATE (d1)-[:GOVERNS]->(des)
CREATE (sp:FeatureSpec {
  name: 'spec-1',
  title: 'Streaming CSV parser replacement',
  in_scope: ['Streaming parser module', 'Wire into parseCsv API', 'Isolated throughput and RSS benchmark harness'],
  out_of_scope: ['TSV or custom delimiter auto-detection'],
  integration_plan: 'Replace internal loop in src/csv.ts while keeping parseCsv(input) signature intact.',
  technologies: ['Node.js Buffer', 'TypeScript'],
  test_strategy: 'RFC 4180 unit tests covering quotes, escaped quotes, CRLF, and chunk boundaries.',
  benchmark_strategy: 'Isolated harness benchmarking 1M synthetic rows measuring ops/sec and peak RSS.',
  created_at: '2026-12-06T10:05:00Z'
})
CREATE (f)-[:HAS_SPEC]->(sp)
CREATE (sp)-[:DERIVES_FROM]->(des)
CREATE (d1)-[:GOVERNS]->(sp)
CREATE (a1:Acceptance {name: 'a-1', text: 'RFC 4180 test suite passes including multi-chunk quoted fields', verification_method: 'npm test -- src/csv.test.ts'})
CREATE (a2:Acceptance {name: 'a-2', text: 'Benchmark harness confirms <32MB peak RSS and >=2x throughput on 1M rows', verification_method: 'node bench/csv-bench.mjs'})
CREATE (sp)-[:HAS_ACCEPTANCE]->(a1)
CREATE (sp)-[:HAS_ACCEPTANCE]->(a2)

CREATE (t_bench:Task {
  name: 'csv-bench-harness',
  title: 'Create isolated CSV benchmark harness',
  type: 'harness',
  status: 'pending',
  acceptance: ['bench/csv-bench.mjs runs cleanly and outputs JSON with rows_per_sec and peak_rss_mb'],
  test_plan: 'Run node bench/csv-bench.mjs --rows 10000 and verify valid JSON output.',
  model_hint: 'cheap',
  review_tier: 'auto',
  failure_policy: 'retry',
  origin: 'planned',
  paths: ['bench/csv-bench.mjs']
})
CREATE (t_bench)-[:OUTPUT]->(bench_path:Field {name: 'csv-bench-harness.out.bench_path', key: 'bench_path', shape: '<repo-relative path>'})
CREATE (t_bench)-[:OUTPUT]->(baseline_json:Field {name: 'csv-bench-harness.out.baseline_json', key: 'baseline_json', shape: '<json string: baseline metrics>'})
CREATE (t_bench)-[:SATISFIES]->(a2)

CREATE (t_impl:Task {
  name: 'streaming-csv-scanner',
  title: 'Implement streaming CSV byte scanner and wire parseCsv',
  type: 'code',
  status: 'pending',
  acceptance: ['npm test -- src/csv.test.ts exits 0', 'node bench/csv-bench.mjs reports peak_rss_mb < 32'],
  test_plan: 'Run scoped RFC 4180 unit tests and benchmark harness.',
  model_hint: 'large',
  review_tier: 'targeted',
  failure_policy: 'retry',
  origin: 'planned',
  paths: ['src/csv.ts', 'src/csv.test.ts']
})
CREATE (t_impl)-[:DEPENDS_ON]->(t_bench)
CREATE (t_impl)-[:INPUT]->(:Field {name: 'streaming-csv-scanner.in.bench_path', key: 'bench_path', shape: '<repo-relative path>'})-[:FROM]->(bench_path)
CREATE (t_impl)-[:OUTPUT]->(:Field {name: 'streaming-csv-scanner.out.changed_files', key: 'changed_files', shape: '<list of repo-relative paths>'})
CREATE (t_impl)-[:OUTPUT]->(:Field {name: 'streaming-csv-scanner.out.bench_result_json', key: 'bench_result_json', shape: '<json string: post-change metrics>'})
CREATE (t_impl)-[:SATISFIES]->(a1)
CREATE (t_impl)-[:SATISFIES]->(a2)
CREATE (d1)-[:GOVERNS]->(t_impl);

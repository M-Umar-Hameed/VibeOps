-- Until December 2026 each Antigravity step without text was indexed as "undefined". Thousands of equal vectors form an
-- island in the HNSW graph, and a search that gets there finds nothing else.
-- As text: a fresh database adds the value 'session' in this same transaction.
DELETE FROM "embeddings" WHERE "source_kind"::text = 'session' AND "content" = E'### Antigravity\nundefined';

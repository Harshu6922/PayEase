-- 08-punch-rules.sql
-- Per-employee rules for reading the punching machine file (usual punch-out,
-- late allowance, overtime on/off, note, machine name). NULL = defaults.

alter table employees add column if not exists punch_rules jsonb;

#!/bin/sh
# Builds the "from scratch" SQL for a NEW (test) Supabase project, in three pasteable parts.
# Usage: sh scripts/build-sql.sh      (run from the repo root; re-run after every new patch)
cd "$(dirname "$0")/../supabase" || exit 1
rm -f build/*.sql
{ echo "-- PART 1 of 3: base database (schema, stage B, stage C). Paste into Supabase SQL Editor and Run."; cat schema.sql stage_b.sql stage_c.sql; } > build/part1_base.sql
{ echo "-- PART 2 of 3: patches 1 to 15. Run after part 1."; for f in patch_0*.sql patch_1[0-5]*.sql; do echo; echo "-- ===== $f ====="; cat "$f"; done; } > build/part2_patches_01_15.sql
{ echo "-- PART 3 of 3: patches 16 onwards. Run after part 2."; for f in $(ls patch_*.sql | sort | awk -F_ '$2+0>=16'); do echo; echo "-- ===== $f ====="; cat "$f"; done; } > build/part3_patches_16_on.sql
ls -l build | awk '{print $5, $9}'

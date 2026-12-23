# Replaces the small instance's database with a copy of Aurora's, then compares
# every table. Runs as a one-off ECS task in the postgres:16 image (CopyTask in
# infra/lib/base-stack.ts); the steps around it are in docs/DEPLOYMENT.md,
# "Moving off Aurora".
#
#   FINAL=1  make the source read-only first, and fail on any difference.
#            Without it this is a rehearsal: the source is live, so a table
#            written to during the copy is reported but is not a failure.
set -euo pipefail

src() { PGPASSWORD="$SRC_PASSWORD" "$1" -h "$SRC_HOST" -p "$SRC_PORT" -U "$DB_ADMIN_USER" "${@:2}"; }
dst() { PGPASSWORD="$DST_PASSWORD" "$1" -h "$DST_HOST" -p "$DST_PORT" -U "$DB_ADMIN_USER" "${@:2}"; }
Q=(-X -q -A -t -v ON_ERROR_STOP=1)

if [ "$SRC_HOST:$SRC_PORT" = "$DST_HOST:$DST_PORT" ]; then echo "source and target are the same server"; exit 1; fi

if [ "${FINAL:-0}" = "1" ]; then
  echo "making the source read-only"
  # The option lets a repeat run through: by then the setting applies to us too.
  PGOPTIONS="-c default_transaction_read_only=off" \
  src psql "${Q[@]}" -d "$DB_NAME" -c "alter database \"$DB_NAME\" set default_transaction_read_only = on"
  # Sessions opened before the change would still be able to write.
  src psql "${Q[@]}" -d "$DB_NAME" -c "select count(pg_terminate_backend(pid)) || ' sessions closed' from pg_stat_activity where datname = current_database() and usename = 'zsite_app'"
fi

echo "recreating the target database"
dst psql "${Q[@]}" -d postgres -c "drop database if exists \"$DB_NAME\" with (force)"
dst psql "${Q[@]}" -d postgres -c "create database \"$DB_NAME\""
# Roles are not part of a dump. The deploy's migration step sets the password.
dst psql "${Q[@]}" -d postgres -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname = 'zsite_app') then create role zsite_app nologin; end if; end \$\$"

echo "copying"
# --no-comments: only the extensions carry any, and RDS owns those.
src pg_dump -d "$DB_NAME" -Fc --no-owner --no-comments -f /tmp/zsite.dump
dst pg_restore -d "$DB_NAME" --no-owner --exit-on-error --single-transaction /tmp/zsite.dump
rm -f /tmp/zsite.dump
dst psql "${Q[@]}" -d "$DB_NAME" -c "analyze"

fingerprint() {
  local t
  "$1" psql "${Q[@]}" -d "$DB_NAME" -c "select format('%I.%I', schemaname, tablename) from pg_tables where schemaname not in ('pg_catalog', 'information_schema') order by 1" > /tmp/tables
  while read -r t; do
    echo "$t $("$1" psql "${Q[@]}" -d "$DB_NAME" -c "select count(*) || ' rows ' || coalesce(sum(hashtextextended(x::text, 0)::numeric), 0) from $t x" < /dev/null)"
  done < /tmp/tables
  "$1" psql "${Q[@]}" -d "$DB_NAME" -c "select 'sequence ' || schemaname || '.' || sequencename || ' ' || coalesce(last_value, 0) from pg_sequences order by 1"
  "$1" psql "${Q[@]}" -d "$DB_NAME" -c "select 'policies ' || count(*) from pg_policies"
  "$1" psql "${Q[@]}" -d "$DB_NAME" -c "select 'functions ' || count(*) from pg_proc where pronamespace = 'public'::regnamespace"
  "$1" psql "${Q[@]}" -d "$DB_NAME" -c "select 'app grants ' || count(*) from information_schema.role_table_grants where grantee = 'zsite_app'"
}
fingerprint src > /tmp/src.txt
fingerprint dst > /tmp/dst.txt
cut -d' ' -f1-3 /tmp/dst.txt

if diff /tmp/src.txt /tmp/dst.txt > /tmp/diff.txt; then
  echo "copy verified: $(grep -c ' rows ' /tmp/dst.txt) tables match"
else
  echo "differences (< source, > target):"; cat /tmp/diff.txt
  if [ "${FINAL:-0}" = "1" ]; then echo "FAILED: do not switch"; exit 1; fi
  echo "rehearsal: the source was live, so tables written to meanwhile can differ"
fi

# Migrations

SQL that changes the schema of a database that already has data. In production the
backend never changes the schema itself (`synchronize` is off there): a person applies
these files, **before** deploying the release that needs them, following
[docs/GITHUB_ACTIONS_DEPLOYMENT.md](../docs/GITHUB_ACTIONS_DEPLOYMENT.md#migrations)
(Neon branch, rehearsal, `schema:diff` at 0, backup, then production).

Development databases with `synchronize` (the default outside production) get the same
change on their own when the backend starts.

| File | What | Reversible |
|---|---|---|
| `20261222_admin_deletion.up.sql` | `deletedAt` in `users` and `devices` (logical deletion), the email unique only among accounts that are not deleted, and a CHECK so that something deleted is never active | `20261222_admin_deletion.down.sql`, only while nothing has been deleted |

Each file is one transaction: either everything applies or nothing does. Apply with the
role that owns the tables:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/20261222_admin_deletion.up.sql
```

`test/admin-deletion-migration.db-spec.ts` applies both files to a throwaway PostgreSQL
and checks that `up` leaves exactly the schema of the entities and `down` exactly the
previous one, keeping the rows.

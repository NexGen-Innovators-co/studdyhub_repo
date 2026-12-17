# Archived migrations

These migration files were applied to the remote database outside the Supabase
migration history (dashboard or ad-hoc SQL). They are not recorded in
`supabase_migrations.schema_migrations`, so they were moved here to keep the
`migrations/` folder in sync with the remote history and to let `supabase db push`
work for new migrations.

Do not move them back into `migrations/`. They are kept for reference only.

-- One line per sequence and its position: taken before the conversion and after it, the two lists are identical.
-- Run by the superuser (another role reads no position of a sequence it has no right on).
SELECT schemaname || '.' || sequencename || '=' || coalesce(last_value::text, 'unused') FROM pg_sequences ORDER BY 1;

// SQL counterpart of flattenJsonbPayload for the submission search fast path.
// Walk JSON values only and prune whole subtrees below secret-like keys.
exports.up = async function up(knex) {
  // migration-lint: allow UNRESOLVED - constant SQL without substitutions; it only creates a function
  await knex.raw(String.raw`
    CREATE OR REPLACE FUNCTION public.search_service_request_answers(payload jsonb)
    RETURNS text
    LANGUAGE sql
    IMMUTABLE
    STRICT
    PARALLEL SAFE
    AS $function$
      WITH RECURSIVE answers(value, position) AS (
        SELECT payload, ARRAY[]::bigint[]
        WHERE jsonb_typeof(payload) IN ('object', 'array')
        UNION ALL
        SELECT child.value, answers.position || child.ordinal
        FROM answers
        CROSS JOIN LATERAL (
          SELECT item.value, row_number() OVER (ORDER BY
            CASE WHEN item.key ~ '^(0|[1-9][0-9]{0,9})$' THEN
              CASE WHEN item.key::bigint < 4294967295 THEN item.key::bigint END
            END NULLS LAST, item.ordinal
          ) AS ordinal
          FROM jsonb_each(CASE WHEN jsonb_typeof(answers.value) = 'object'
            THEN answers.value ELSE '{}'::jsonb END) WITH ORDINALITY AS item(key, value, ordinal)
          WHERE item.key !~* 'password|secret|token|api_key|authorization'
          UNION ALL
          SELECT item.value, item.ordinal
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(answers.value) = 'array'
            THEN answers.value ELSE '[]'::jsonb END) WITH ORDINALITY AS item(value, ordinal)
        ) AS child
      )
      SELECT nullif(btrim(regexp_replace(
        string_agg(regexp_replace(value #>> '{}',
          'data:image/[a-zA-Z0-9.+-]{1,109};[bB][aA][sS][eE]64,[a-zA-Z0-9+/= \t\n\r\f\v]*', ' ', 'g'),
          ' ' ORDER BY position),
        U&'[\0009-\000D\0020\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]+', ' ', 'g'
      )), '')
      FROM answers
      WHERE jsonb_typeof(value) = 'string'
    $function$
  `);
};

exports.down = async function down(knex) {
  await knex.raw('DROP FUNCTION IF EXISTS public.search_service_request_answers(jsonb)');
};

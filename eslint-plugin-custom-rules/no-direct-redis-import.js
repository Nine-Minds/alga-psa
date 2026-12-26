/**
 * Redis connections are created only by `@alga-psa/core/redis`, so that each
 * process shares one client and every extra connection is tracked and closed.
 * Type-only imports are allowed.
 *
 * A custom rule rather than `no-restricted-imports`: config blocks for that rule
 * replace each other on overlapping files, and it ignores `import()`/`require()`.
 */
const RESTRICTED = /^(redis|ioredis)(\/|$)|^@redis\//;

const isRestricted = (source) => typeof source?.value === 'string' && RESTRICTED.test(source.value);

const isTypeOnly = (node) => {
  if (node.importKind === 'type' || node.exportKind === 'type') return true;
  const specifiers = node.specifiers ?? [];
  return specifiers.length > 0 && specifiers.every((s) => s.importKind === 'type' || s.exportKind === 'type');
};

export default {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      restricted:
        "Do not import '{{name}}' directly. Use @alga-psa/core/redis: getSharedRedisClient() for commands, withDedicatedRedisClient()/openDedicatedRedisClient() for blocking reads and pub/sub.",
    },
  },
  create(context) {
    const report = (node, source) =>
      context.report({ node, messageId: 'restricted', data: { name: source.value } });
    const checkDeclaration = (node) => {
      if (isRestricted(node.source) && !isTypeOnly(node)) report(node, node.source);
    };
    return {
      ImportDeclaration: checkDeclaration,
      ExportNamedDeclaration: checkDeclaration,
      ExportAllDeclaration: checkDeclaration,
      ImportExpression(node) {
        if (isRestricted(node.source)) report(node, node.source);
      },
      CallExpression(node) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'require' && isRestricted(node.arguments[0])) {
          report(node, node.arguments[0]);
        }
      },
    };
  },
};

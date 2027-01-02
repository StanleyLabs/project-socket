import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

const root = import.meta.dirname;
const tsFiles = ['**/*.ts', '**/*.mts', '**/*.cts'];
const jsFiles = ['**/*.js', '**/*.mjs', '**/*.cjs'];

const isMachine = (file) => file.endsWith('.machine.ts');
const isMachineTest = (file) => file.endsWith('.machine.test.ts');
const onlyIn = (...allowed) => (file) => allowed.includes(file);

// The platform checks exercise these libraries directly.
const platformTest = 'checks/platform/platform.test.ts';
const lockHolder = 'checks/platform/hold-lock.mjs';
const dataFolderHelper = 'apps/brain/test/data-folder-helper.ts';

// Each module may be imported only by the files its rule allows.
const moduleRules = [
  {
    modules: ['ws'],
    allows: onlyIn('apps/brain/src/server/server.ts'),
    where: 'apps/brain/src/server/server.ts',
  },
  {
    modules: ['@cedar-policy/cedar-wasm'],
    allows: onlyIn('apps/brain/src/policy/cedar.ts', platformTest),
    where: 'apps/brain/src/policy/cedar.ts',
  },
  {
    modules: ['node:sqlite'],
    allows: onlyIn('apps/brain/src/data-folder.ts', 'apps/brain/src/log/action-log.ts', lockHolder, dataFolderHelper),
    where: 'apps/brain/src/data-folder.ts, apps/brain/src/log/action-log.ts and apps/brain/test/data-folder-helper.ts',
  },
  {
    modules: ['node:events', 'events'],
    allows: onlyIn('apps/brain/src/events/bus.ts'),
    where: 'apps/brain/src/events/bus.ts',
  },
  {
    modules: ['xstate'],
    allows: (file) => isMachine(file) || isMachineTest(file),
    where: '*.machine.ts and *.machine.test.ts',
  },
  {
    modules: ['ai', '@ai-sdk/openai-compatible'],
    allows: onlyIn('apps/brain/src/models/ollama.ts'),
    where: 'apps/brain/src/models/ollama.ts',
  },
];

const machineBannedModules = ['timers', 'node:timers', 'perf_hooks', 'node:perf_hooks'];

function matchesModule(specifier, name) {
  return specifier === name || specifier.startsWith(`${name}/`);
}

// Path relative to the repo root, always with forward slashes.
function repoPath(absolute) {
  return path.relative(root, absolute).split(path.sep).join('/');
}

function isInside(file, folder) {
  return file === folder || file.startsWith(`${folder}/`);
}

function bodyPackageNames() {
  const bodies = path.join(root, 'bodies');
  if (!existsSync(bodies)) return [];
  return readdirSync(bodies, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(bodies, entry.name, 'package.json'))
    .filter((manifest) => existsSync(manifest))
    .map((manifest) => JSON.parse(readFileSync(manifest, 'utf8')).name)
    .filter((name) => typeof name === 'string');
}

function importsDriver(specifier, fromFile) {
  let target;
  if (specifier.startsWith('file:')) {
    target = fileURLToPath(specifier);
  } else if (specifier.startsWith('.') || path.isAbsolute(specifier)) {
    target = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return false;
  }
  return repoPath(target).toLowerCase() === 'apps/desktop/src/driver.ts';
}

function importsBody(specifier, fromFile, bodyPackages) {
  if (bodyPackages.some((name) => matchesModule(specifier, name))) return true;
  let target;
  if (specifier.startsWith('file:')) {
    target = fileURLToPath(specifier);
  } else if (specifier.startsWith('.') || path.isAbsolute(specifier)) {
    target = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return false;
  }
  // Windows ignores case in paths, so compare without it.
  return isInside(repoPath(target).toLowerCase(), 'bodies');
}

function staticString(node) {
  if (!node) return undefined;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  if (node.type === 'TSLiteralType') return staticString(node.literal);
  return undefined;
}

const loaders = new Set(['require', 'getBuiltinModule']);

function isLoaderCall(callee) {
  if (callee.type === 'Identifier') return loaders.has(callee.name);
  return callee.type === 'MemberExpression' && loaders.has(propertyName(callee));
}

function propertyName(node) {
  const key = node.type === 'MemberExpression' ? node.property : node.key;
  if (!node.computed && key.type === 'Identifier') return key.name;
  return staticString(key);
}

const importBoundaries = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      restricted: "'{{specifier}}' may be imported only in {{where}}.",
      machine: "State machines must be pure and may not import '{{specifier}}'.",
      body: "The brain may not import from bodies/ ('{{specifier}}').",
      driver: "The Cua Driver adapter may be imported only by the Windows body ('{{specifier}}').",
    },
  },
  create(context) {
    const file = repoPath(context.filename);
    const inBrain = isInside(file.toLowerCase(), 'apps/brain');
    const bodyPackages = inBrain ? bodyPackageNames() : [];

    function check(node) {
      const specifier = staticString(node);
      if (specifier === undefined) return;
      for (const rule of moduleRules) {
        if (rule.modules.some((name) => matchesModule(specifier, name)) && !rule.allows(file)) {
          context.report({ node, messageId: 'restricted', data: { specifier, where: rule.where } });
        }
      }
      if (isMachine(file) && machineBannedModules.some((name) => matchesModule(specifier, name))) {
        context.report({ node, messageId: 'machine', data: { specifier } });
      }
      if (inBrain && importsBody(specifier, context.filename, bodyPackages)) {
        context.report({ node, messageId: 'body', data: { specifier } });
      }
      if (importsDriver(specifier, context.filename) && !isInside(file.toLowerCase(), 'apps/desktop')) {
        context.report({ node, messageId: 'driver', data: { specifier } });
      }
    }

    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
      TSImportType: (node) => check(node.source ?? node.argument),
      TSExternalModuleReference: (node) => check(node.expression),
      CallExpression: (node) => {
        if (isLoaderCall(node.callee)) check(node.arguments[0]);
      },
    };
  },
};

const bannedGlobals = new Set(['setTimeout', 'setInterval', 'setImmediate', 'Date', 'performance']);
const bannedKeys = new Set(['after', 'invoke', 'delay']);
const bannedActors = new Set(['spawn', 'spawnChild', 'createActor', 'createEmptyActor']);

const pureMachine = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      impure: "State machines must be pure: '{{name}}' is not allowed. Pass time in the event and return effects.",
    },
  },
  create(context) {
    const report = (node, name) => context.report({ node, messageId: 'impure', data: { name } });
    const checkKey = (node) => {
      const name = propertyName(node);
      if (bannedKeys.has(name)) report(node.key, name);
    };

    return {
      // Catches bare uses and uses through globalThis.
      'Program:exit'(node) {
        const scope = context.sourceCode.getScope(node);
        for (const ref of scope.through) {
          if (bannedGlobals.has(ref.identifier.name)) report(ref.identifier, ref.identifier.name);
        }
        for (const name of bannedGlobals) {
          for (const ref of scope.set.get(name)?.references ?? []) report(ref.identifier, name);
        }
      },
      MemberExpression(node) {
        const name = propertyName(node);
        const object = node.object.type === 'Identifier' ? node.object.name : undefined;
        if (name === 'hrtime') report(node, 'process.hrtime');
        else if (bannedActors.has(name)) report(node, name);
        else if ((object === 'globalThis' || object === 'global') && bannedGlobals.has(name)) {
          report(node, name);
        }
      },
      Property: checkKey,
      Identifier(node) {
        if (!bannedActors.has(node.name)) return;
        const parent = node.parent;
        // Member access is reported above.
        if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed) return;
        // Report a shorthand property or an unrenamed import once.
        if (parent.type === 'Property' && parent.shorthand && parent.key === node) return;
        if (parent.type === 'ImportSpecifier' && parent.imported === node && parent.local.name === node.name) return;
        if (parent.type === 'ExportSpecifier' && parent.exported === node && parent.local.name === node.name) return;
        report(node, node.name);
      },
    };
  },
};

export default defineConfig(
  globalIgnores(['**/dist/', '**/coverage/']),
  tseslint.configs.recommendedTypeChecked,
  {
    files: tsFiles,
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: root,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
  {
    files: jsFiles,
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    files: [...tsFiles, ...jsFiles],
    plugins: {
      project: {
        rules: {
          'import-boundaries': importBoundaries,
          'pure-machine': pureMachine,
        },
      },
    },
    rules: {
      'project/import-boundaries': 'error',
    },
  },
  {
    files: ['**/*.machine.ts'],
    rules: {
      'project/pure-machine': 'error',
    },
  },
);

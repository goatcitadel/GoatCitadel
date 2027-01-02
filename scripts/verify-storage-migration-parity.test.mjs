import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import ts from "typescript";
import {
  POSTGRES_V2_DYNAMIC_BOOTSTRAP_EXCEPTION,
  buildAppendOnlyStorageMigrationManifest,
  createStorageMigrationManifest,
  extractPostgresMigrationRegistry,
  extractSqliteMigrationRegistry,
  findMigrationParityErrors,
  findPostgresRuntimeIntegrityErrors,
  findStorageMigrationManifestErrors,
  findStorageMigrationLineageErrors,
  findStorageMigrationSemanticOwnershipErrors,
  loadStorageTypeScriptSourceFiles,
} from "./verification/lib/storage-migration-manifest.mjs";
import { loadStorageMigrationBaseManifest } from "./verification/lib/storage-migration-lineage.mjs";

const execFileAsync = promisify(execFile);

function postgresSource(entries) {
  return `
    import { buildPostgresRuntimeSchemaSql } from "./runtime-schema.js";
    const POSTGRES_V7_FROZEN_SCHEMA_SQL = "SELECT 7;";
    export const POSTGRES_MIGRATIONS = [${entries}];
  `;
}

const TEST_RUNTIME_SCHEMA_SOURCE = `
  export function buildPostgresRuntimeSchemaSql() {
    return buildPostgresRuntimeSchemaSqlFromBlueprint(createSqliteSchemaBlueprint());
  }
`;
const TEST_RUNTIME_SCHEMA_INTERNAL_SOURCE = `
  export function buildPostgresRuntimeSchemaSqlFromBlueprint() {
    return "SELECT 1;";
  }
`;
const TEST_SQLITE_BLUEPRINT_SOURCE = `
  export function createSqliteSchemaBlueprint() {
    return createSqliteSchemaBlueprintFromDatabase(createDatabase());
  }
  function createSqliteSchemaBlueprintFromDatabase() {
    return { tables: [] };
  }
`;

function extractPostgresWithOwners(source, options = {}) {
  return extractPostgresMigrationRegistry(source, {
    ...options,
    runtimeSchemaSource: TEST_RUNTIME_SCHEMA_SOURCE,
    runtimeSchemaInternalSource: TEST_RUNTIME_SCHEMA_INTERNAL_SOURCE,
    sqliteSource: TEST_SQLITE_BLUEPRINT_SOURCE,
  });
}

function sqliteSource(entries) {
  return `
    function createOne(db) { db.exec("SELECT 1"); }
    function createTwo(db) { db.exec("SELECT 2"); }
    const SCHEMA_MIGRATION_GROUPS = [{
      name: "canonical",
      migrations: [${entries}],
    }];
  `;
}

function appendSyntheticSqliteMigrationGroup(
  source,
  { version, name = "synthetic_append_only_test", groupName = "synthetic_append_only_group" },
) {
  const sourceFile = ts.createSourceFile(
    "packages/storage/src/sqlite.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const registries = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) {
      continue;
    }
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== "SCHEMA_MIGRATION_GROUPS") {
        continue;
      }
      if (!declaration.initializer || !ts.isArrayLiteralExpression(declaration.initializer)) {
        throw new Error("Top-level SCHEMA_MIGRATION_GROUPS must be initialized with an array literal.");
      }
      registries.push(declaration.initializer);
    }
  }
  if (registries.length !== 1) {
    throw new Error(`Expected exactly one top-level SCHEMA_MIGRATION_GROUPS array, found ${registries.length}.`);
  }

  const registry = registries[0];
  const closingBracketIndex = registry.end - 1;
  if (source[closingBracketIndex] !== "]") {
    throw new Error("SCHEMA_MIGRATION_GROUPS array did not end at a closing bracket.");
  }
  const closingLineStart = source.lastIndexOf("\n", closingBracketIndex - 1) + 1;
  const registryIndent = source.slice(closingLineStart, closingBracketIndex);
  if (!/^[\t ]*$/u.test(registryIndent)) {
    throw new Error("SCHEMA_MIGRATION_GROUPS closing bracket must be on its own indented line.");
  }

  const firstElement = registry.elements[0];
  const firstElementStart = firstElement?.getStart(sourceFile, false);
  const firstElementLineStart =
    firstElementStart === undefined ? -1 : source.lastIndexOf("\n", firstElementStart - 1) + 1;
  const observedGroupIndent =
    firstElementStart === undefined ? "" : source.slice(firstElementLineStart, firstElementStart);
  const groupIndent =
    /^[\t ]+$/u.test(observedGroupIndent) && observedGroupIndent.startsWith(registryIndent)
      ? observedGroupIndent
      : `${registryIndent}  `;
  const indentUnit = groupIndent.slice(registryIndent.length) || "  ";
  const propertyIndent = `${groupIndent}${indentUnit}`;
  const migrationIndent = `${propertyIndent}${indentUnit}`;
  const fieldIndent = `${migrationIndent}${indentUnit}`;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const syntheticGroup = [
    `${groupIndent}{`,
    `${propertyIndent}name: ${JSON.stringify(groupName)},`,
    `${propertyIndent}migrations: [`,
    `${migrationIndent}{`,
    `${fieldIndent}version: ${version},`,
    `${fieldIndent}name: ${JSON.stringify(name)},`,
    `${fieldIndent}up: () => {},`,
    `${migrationIndent}},`,
    `${propertyIndent}],`,
    `${groupIndent}},`,
    "",
  ].join(newline);

  const lastElement = registry.elements.at(-1);
  const needsSeparator = lastElement !== undefined && !registry.elements.hasTrailingComma;
  const sourceWithSeparator = needsSeparator
    ? `${source.slice(0, lastElement.end)},${source.slice(lastElement.end)}`
    : source;
  const adjustedClosingLineStart = closingLineStart + (needsSeparator ? 1 : 0);

  return `${sourceWithSeparator.slice(0, adjustedClosingLineStart)}${syntheticGroup}${sourceWithSeparator.slice(adjustedClosingLineStart)}`;
}

test("extracts only direct registry entries and keeps migrations after comments", () => {
  const records = extractPostgresMigrationRegistry(
    `
      const decoy = { version: 999, name: "comment_decoy", sql: "SELECT 999" };
      export const POSTGRES_MIGRATIONS = [
        { version: 61, name: "sixty_one", sql: "SELECT 61" },
        // The old regex skipped both of these because comments preceded the object.
        { version: 62, name: "sixty_two", sql: "SELECT 62" },
        /* keep extracting direct entries */
        { version: 63, name: "sixty_three", sql: "SELECT 63" },
      ];
    `,
    { requireContiguousFromOne: false },
  );

  assert.deepEqual(
    records.migrations.map(({ version, name }) => ({ version, name })),
    [
      { version: 61, name: "sixty_one" },
      { version: 62, name: "sixty_two" },
      { version: 63, name: "sixty_three" },
    ],
  );
});

test("extracts direct SQLite entries from SCHEMA_MIGRATION_GROUPS", () => {
  const registry = extractSqliteMigrationRegistry(
    sqliteSource(`
    { version: 1, name: "one", up: createOne },
    { version: 2, name: "two_parity", up: (db) => db.exec("SELECT 2") }
  `),
  );

  assert.deepEqual(
    registry.migrations.map(({ version, name, groupName }) => ({ version, name, groupName })),
    [
      { version: 1, name: "one", groupName: "canonical" },
      { version: 2, name: "two_parity", groupName: "canonical" },
    ],
  );
});

test("AST helper appends a migration group across indentation, CRLF, and tail comments", () => {
  const cases = [
    {
      newline: "\n",
      registryIndent: "",
      groupIndent: "  ",
      indentUnit: "  ",
      tailComment: "  // preserve registry tail",
    },
    {
      newline: "\r\n",
      registryIndent: "\t",
      groupIndent: "\t\t",
      indentUnit: "\t",
      tailComment: "\t\t/* preserve CRLF tail */",
    },
    {
      newline: "\n",
      registryIndent: "    ",
      groupIndent: "      ",
      indentUnit: "  ",
      tailComment: "      // preserve custom indent",
    },
  ];

  for (const { newline, registryIndent, groupIndent, indentUnit, tailComment } of cases) {
    const source = [
      "function nestedDecoy() {",
      "  const SCHEMA_MIGRATION_GROUPS = [];",
      "}",
      "const createOne = () => {};",
      `${registryIndent}const SCHEMA_MIGRATION_GROUPS = [`,
      `${groupIndent}{`,
      `${groupIndent}${indentUnit}name: "canonical",`,
      `${groupIndent}${indentUnit}migrations: [{ version: 1, name: "one", up: createOne }],`,
      `${groupIndent}},`,
      tailComment,
      `${registryIndent}];`,
      "",
    ].join(newline);
    const appended = appendSyntheticSqliteMigrationGroup(source, { version: 2 });
    const registry = extractSqliteMigrationRegistry(appended);

    assert.equal(registry.migrations.length, 2);
    assert.deepEqual(
      registry.migrations.map(({ version, name, groupName }) => ({ version, name, groupName })),
      [
        { version: 1, name: "one", groupName: "canonical" },
        { version: 2, name: "synthetic_append_only_test", groupName: "synthetic_append_only_group" },
      ],
    );
    assert.ok(appended.includes(tailComment));
    assert.ok(
      appended.includes(
        `${newline}${groupIndent}{${newline}${groupIndent}${indentUnit}name: "synthetic_append_only_group",`,
      ),
    );
    if (newline === "\r\n") {
      assert.equal(appended.replaceAll("\r\n", "").includes("\n"), false, "helper must preserve CRLF endings");
    }
  }

  assert.throws(
    () =>
      appendSyntheticSqliteMigrationGroup("const SCHEMA_MIGRATION_GROUPS = []; const SCHEMA_MIGRATION_GROUPS = [];", {
        version: 1,
      }),
    /exactly one top-level SCHEMA_MIGRATION_GROUPS array/u,
  );
});

test("AST helper inserts a separator when the prior migration group has no trailing comma", () => {
  const source = [
    "const createOne = () => {};",
    "const SCHEMA_MIGRATION_GROUPS = [",
    "  {",
    '    name: "canonical",',
    '    migrations: [{ version: 1, name: "one", up: createOne }],',
    "  }",
    "];",
    "",
  ].join("\n");

  const appended = appendSyntheticSqliteMigrationGroup(source, { version: 2 });
  const registry = extractSqliteMigrationRegistry(appended);
  assert.equal(registry.migrations.length, 2);
  assert.ok(appended.includes("\n  },\n  {"));
});

test("definition hashes ignore comments and formatting but detect code changes", () => {
  const compact = extractPostgresMigrationRegistry(postgresSource('{version:1,name:"one",sql:`SELECT 1;`}'));
  const formatted = extractPostgresMigrationRegistry(
    postgresSource(`
      {
        // formatting-only change
        version: 1,
        name: "one",
        sql: \`SELECT 1;\`,
      }
    `),
  );
  const changed = extractPostgresMigrationRegistry(postgresSource('{version:1,name:"one",sql:`SELECT 2;`}'));

  assert.equal(compact.migrations[0]?.definitionSha256, formatted.migrations[0]?.definitionSha256);
  assert.notEqual(compact.migrations[0]?.definitionSha256, changed.migrations[0]?.definitionSha256);
});

test("resolved Postgres payload hashes detect frozen constant changes", () => {
  const firstSource = `
      import { buildPostgresRuntimeSchemaSql } from "./runtime-schema.js";
      const POSTGRES_V7_FROZEN_SCHEMA_SQL = "SELECT 7;";
      export const POSTGRES_MIGRATIONS = [
        { version: 2, name: "canonical_runtime_schema", sql: buildPostgresRuntimeSchemaSql() },
        {
          version: 7,
          name: "canonical_runtime_schema_repairs",
          sql: \`\${POSTGRES_V7_FROZEN_SCHEMA_SQL}\`,
        },
      ];
    `;
  const changedSource = `
      import { buildPostgresRuntimeSchemaSql } from "./runtime-schema.js";
      const POSTGRES_V7_FROZEN_SCHEMA_SQL = "SELECT changed;";
      export const POSTGRES_MIGRATIONS = [
        { version: 2, name: "canonical_runtime_schema", sql: buildPostgresRuntimeSchemaSql() },
        {
          version: 7,
          name: "canonical_runtime_schema_repairs",
          sql: \`\${POSTGRES_V7_FROZEN_SCHEMA_SQL}\`,
        },
      ];
    `;
  const first = extractPostgresWithOwners(firstSource, { requireContiguousFromOne: false });
  const changed = extractPostgresWithOwners(changedSource, { requireContiguousFromOne: false });

  assert.equal(first.migrations[1]?.definitionSha256, changed.migrations[1]?.definitionSha256);
  assert.match(first.migrations[1]?.sqlPayloadSha256 ?? "", /^[a-f0-9]{64}$/);
  assert.notEqual(first.migrations[1]?.sqlPayloadSha256, changed.migrations[1]?.sqlPayloadSha256);

  const sqlite = extractSqliteMigrationRegistry(sqliteSource('{ version: 1, name: "one", up: createOne }'));
  const manifest = createStorageMigrationManifest({ sqlite, postgres: first });
  assert.match(
    findStorageMigrationManifestErrors({ manifest, sqlite, postgres: changed })[0] ?? "",
    /resolved behavior digest/i,
  );
  assert.throws(
    () => buildAppendOnlyStorageMigrationManifest({ manifest, sqlite, postgres: changed }),
    /existing Postgres migration.*drift/i,
  );
});

test("resolved static Postgres payload hashes cover direct SQL", () => {
  const registry = extractPostgresMigrationRegistry(
    `
      export const POSTGRES_MIGRATIONS = [{
        version: 1,
        name: "direct_sql",
        sql: \`SELECT 1;\`,
      }];
    `,
  );
  assert.match(registry.migrations[0]?.sqlPayloadSha256 ?? "", /^[a-f0-9]{64}$/);
});

test("SQLite implementation hashes detect local helper body changes", () => {
  const first = extractSqliteMigrationRegistry(`
    function createOne(db) { db.exec("SELECT 1"); }
    const SCHEMA_MIGRATION_GROUPS = [{
      name: "canonical",
      migrations: [{ version: 1, name: "one", up: createOne }],
    }];
  `);
  const changed = extractSqliteMigrationRegistry(`
    function createOne(db) { db.exec("SELECT changed"); }
    const SCHEMA_MIGRATION_GROUPS = [{
      name: "canonical",
      migrations: [{ version: 1, name: "one", up: createOne }],
    }];
  `);
  const reformatted = extractSqliteMigrationRegistry(`
    // formatting and comments do not change executable ownership
    function createOne(db) {
      db.exec("SELECT 1");
    }
    const SCHEMA_MIGRATION_GROUPS = [
      {
        name: "canonical",
        migrations: [{ version: 1, name: "one", up: createOne }],
      },
    ];
  `);

  assert.equal(first.migrations[0]?.definitionSha256, changed.migrations[0]?.definitionSha256);
  assert.match(first.migrations[0]?.implementationSha256 ?? "", /^[a-f0-9]{64}$/);
  assert.equal(first.migrations[0]?.implementationSha256, reformatted.migrations[0]?.implementationSha256);
  assert.notEqual(first.migrations[0]?.implementationSha256, changed.migrations[0]?.implementationSha256);
});

test("canonical TypeScript token hashes detect semantic unary operator changes", () => {
  const negate = extractSqliteMigrationRegistry(`
    function createOne(value) { return !value; }
    const SCHEMA_MIGRATION_GROUPS = [{
      name: "canonical",
      migrations: [{ version: 1, name: "one", up: createOne }],
    }];
  `);
  const coerce = extractSqliteMigrationRegistry(`
    function createOne(value) { return +value; }
    const SCHEMA_MIGRATION_GROUPS = [{
      name: "canonical",
      migrations: [{ version: 1, name: "one", up: createOne }],
    }];
  `);

  assert.notEqual(negate.migrations[0]?.implementationSha256, coerce.migrations[0]?.implementationSha256);
});

test("canonical hashes preserve ASI-sensitive parse structure", () => {
  const returned = extractSqliteMigrationRegistry(`
    function createOne(db) { return db.exec("SELECT 1"); }
    const SCHEMA_MIGRATION_GROUPS = [{
      name: "canonical",
      migrations: [{ version: 1, name: "one", up: createOne }],
    }];
  `);
  const unreachable = extractSqliteMigrationRegistry(`
    function createOne(db) { return
      db.exec("SELECT 1"); }
    const SCHEMA_MIGRATION_GROUPS = [{
      name: "canonical",
      migrations: [{ version: 1, name: "one", up: createOne }],
    }];
  `);

  assert.notEqual(returned.migrations[0]?.implementationSha256, unreachable.migrations[0]?.implementationSha256);
});

test("SQLite implementation hashes detect imported helper body changes", () => {
  const sourcePath = "packages/storage/src/sqlite.ts";
  const source = `
    import { createOne } from "./sqlite/imported-helper.js";
    const SCHEMA_MIGRATION_GROUPS = [{
      name: "canonical",
      migrations: [{ version: 1, name: "one", up: createOne }],
    }];
  `;
  const first = extractSqliteMigrationRegistry(source, {
    sourcePath,
    sourceFiles: new Map([
      [sourcePath, source],
      ["packages/storage/src/sqlite/imported-helper.ts", 'export function createOne(db) { db.exec("SELECT 1"); }'],
    ]),
  });
  const changed = extractSqliteMigrationRegistry(source, {
    sourcePath,
    sourceFiles: new Map([
      [sourcePath, source],
      [
        "packages/storage/src/sqlite/imported-helper.ts",
        'export function createOne(db) { db.exec("SELECT changed"); }',
      ],
    ]),
  });

  assert.equal(first.migrations[0]?.definitionSha256, changed.migrations[0]?.definitionSha256);
  assert.notEqual(first.migrations[0]?.implementationSha256, changed.migrations[0]?.implementationSha256);
  assert.throws(
    () => extractSqliteMigrationRegistry(source, { sourcePath, sourceFiles: new Map([[sourcePath, source]]) }),
    /relative source.*not available/i,
  );
});

test("SQLite implementation closures follow local export aliases without dropping their source", () => {
  const sourcePath = "packages/storage/src/sqlite.ts";
  const source = `import { createOne } from "./helper.js";
    const SCHEMA_MIGRATION_GROUPS = [{ name: "canonical",
      migrations: [{ version: 1, name: "one", up: createOne }] }];`;
  const extract = (sql) =>
    extractSqliteMigrationRegistry(source, {
      sourcePath,
      sourceFiles: new Map([
        [sourcePath, source],
        [
          "packages/storage/src/helper.ts",
          `const unrelated = 1; export { unrelated };
        function implementation(db) { db.exec(${JSON.stringify(sql)}); }
        export { implementation as createOne };`,
        ],
      ]),
    });
  const original = extract("SELECT 1").migrations[0];
  const changed = extract("SELECT 2").migrations[0];
  assert.equal(original.definitionSha256, changed.definitionSha256);
  assert.notEqual(original.implementationSha256, changed.implementationSha256);
});

test("SQLite implementation closures include workspace package exports", async () => {
  const [sourceFiles, sqliteSourceText] = await Promise.all([
    loadStorageTypeScriptSourceFiles(new URL("../", import.meta.url)),
    readFile(new URL("../packages/storage/src/sqlite.ts", import.meta.url), "utf8"),
  ]);
  const contractsPolicyPath = "packages/contracts/src/prompt-pack.ts";
  const policySource = sourceFiles.get(contractsPolicyPath);
  assert.equal(typeof policySource, "string", "contracts prompt-pack source must be in the verifier graph");
  const changedPolicySource = policySource.replace(
    /DEFAULT_PROMPT_PACK_POLICY_V2: PromptPackPolicyV2 = \{([\s\S]*?)threshold: 75,/u,
    "DEFAULT_PROMPT_PACK_POLICY_V2: PromptPackPolicyV2 = {$1threshold: 76,",
  );
  assert.notEqual(changedPolicySource, policySource, "test mutation must change the v2 threshold");
  const changedSourceFiles = new Map(sourceFiles);
  changedSourceFiles.set(contractsPolicyPath, changedPolicySource);
  const first = extractSqliteMigrationRegistry(sqliteSourceText, { sourceFiles });
  const changed = extractSqliteMigrationRegistry(sqliteSourceText, { sourceFiles: changedSourceFiles });

  for (const version of [14, 19, 53]) {
    assert.notEqual(
      first.migrations.find((migration) => migration.version === version)?.implementationSha256,
      changed.migrations.find((migration) => migration.version === version)?.implementationSha256,
      `SQLite v${version} must lock DEFAULT_PROMPT_PACK_POLICY_V2`,
    );
  }
});

test("fails closed on spread, dynamic, duplicate, and malformed registry definitions", () => {
  assert.throws(
    () => extractPostgresMigrationRegistry("const other = []; export const POSTGRES_MIGRATIONS = [...other];"),
    /spread/i,
  );
  assert.throws(
    () =>
      extractPostgresMigrationRegistry(
        'const version = 1; export const POSTGRES_MIGRATIONS = [{ version, name: "one", sql: "" }];',
      ),
    /version.*numeric literal/i,
  );
  assert.throws(
    () =>
      extractPostgresMigrationRegistry(
        'const sql = ""; export const POSTGRES_MIGRATIONS = [{ version: 1, name: "one", sql }];',
      ),
    /sql.*property assignment/i,
  );
  assert.throws(
    () =>
      extractSqliteMigrationRegistry(
        'const migrations = []; const SCHEMA_MIGRATION_GROUPS = [{ name: "canonical", migrations }];',
      ),
    /migrations.*array literal/i,
  );
  assert.throws(
    () =>
      extractSqliteMigrationRegistry(
        'const up = () => {}; const SCHEMA_MIGRATION_GROUPS = [{ name: "canonical", migrations: [{ version: 1, name: "one", up }] }];',
      ),
    /up.*property assignment/i,
  );
  assert.throws(
    () =>
      extractSqliteMigrationRegistry(`
        const helpers = { createOne() {} };
        const SCHEMA_MIGRATION_GROUPS = [{
          name: "canonical",
          migrations: [{ version: 1, name: "one", up: helpers.createOne }],
        }];
      `),
    /up.*identifier.*function expression/i,
  );
  const workspaceSourcePath = "packages/storage/src/sqlite.ts";
  const workspaceSource = `
    import { createOne } from "./sqlite/workspace-helper.js";
    const SCHEMA_MIGRATION_GROUPS = [{
      name: "canonical",
      migrations: [{ version: 1, name: "one", up: createOne }],
    }];
  `;
  assert.throws(
    () =>
      extractSqliteMigrationRegistry(workspaceSource, {
        sourcePath: workspaceSourcePath,
        sourceFiles: new Map([
          [workspaceSourcePath, workspaceSource],
          [
            "packages/storage/src/sqlite/workspace-helper.ts",
            'import { POLICY } from "@goatcitadel/unmapped"; export function createOne() { return POLICY; }',
          ],
        ]),
      }),
    /workspace source.*not configured/i,
  );
  assert.throws(
    () =>
      extractPostgresMigrationRegistry(
        postgresSource('{ version: 1, name: "one", sql: "" }, { version: 1, name: "again", sql: "" }'),
      ),
    /duplicated.*1/i,
  );
  assert.throws(
    () => extractPostgresMigrationRegistry("export const POSTGRES_MIGRATIONS = [{ version: 1,"),
    /could not be parsed as TypeScript.*'}' expected/i,
  );
});

test("uses a supported fail-closed TypeScript syntax diagnostics API", async () => {
  const implementation = await readFile(
    new URL("./verification/lib/storage-migration-manifest.mjs", import.meta.url),
    "utf8",
  );

  assert.doesNotMatch(implementation, /\.parseDiagnostics\b/u);
  assert.match(implementation, /createProgram/u);
  assert.match(implementation, /getSyntacticDiagnostics/u);
  assert.match(implementation, /Array\.isArray\(diagnostics\)/u);
});

test("requires parity-bearing migrations on both storage backends and in the same order", () => {
  assert.deepEqual(findMigrationParityErrors(["first", "foo_parity"], ["first"]), [
    "SQLite parity migration missing from Postgres: foo_parity",
  ]);
  assert.deepEqual(findMigrationParityErrors(["first"], ["first", "foo_parity"]), [
    "Postgres parity migration missing from SQLite: foo_parity",
  ]);
  assert.deepEqual(findMigrationParityErrors(["a_parity", "b_parity"], ["b_parity", "a_parity"]), [
    "SQLite/Postgres parity migration ordering diverges.",
  ]);
});

test("requires complete exact manifest equality", () => {
  const sqlite = extractSqliteMigrationRegistry(sqliteSource('{ version: 1, name: "one", up: createOne }'));
  const postgres = extractPostgresWithOwners(
    postgresSource(`
      { version: 1, name: "one", sql: "SELECT 1" },
      { version: 2, name: "canonical_runtime_schema", sql: buildPostgresRuntimeSchemaSql() }
    `),
  );
  const manifest = createStorageMigrationManifest({ sqlite, postgres });

  assert.deepEqual(findStorageMigrationManifestErrors({ manifest, sqlite, postgres }), []);

  const changed = structuredClone(manifest);
  changed.sources.postgres.migrations[0].definitionSha256 = "0".repeat(64);
  assert.match(findStorageMigrationManifestErrors({ manifest: changed, sqlite, postgres })[0] ?? "", /exactly match/i);

  const extra = structuredClone(manifest);
  extra.sources.sqlite.migrations.push({
    version: 2,
    name: "untracked_extra",
    groupName: "canonical",
    definitionSha256: "1".repeat(64),
  });
  assert.match(findStorageMigrationManifestErrors({ manifest: extra, sqlite, postgres })[0] ?? "", /exactly match/i);
});

test("makes the Postgres v2 dynamic bootstrap limitation explicit", () => {
  const sqlite = extractSqliteMigrationRegistry(sqliteSource('{ version: 1, name: "one", up: createOne }'));
  const postgres = extractPostgresWithOwners(
    postgresSource(`
      { version: 1, name: "one", sql: "SELECT 1" },
      { version: 2, name: "canonical_runtime_schema", sql: buildPostgresRuntimeSchemaSql() }
    `),
  );
  const manifest = createStorageMigrationManifest({ sqlite, postgres });

  assert.deepEqual(manifest.exceptions[0], {
    ...POSTGRES_V2_DYNAMIC_BOOTSTRAP_EXCEPTION,
    ownerProvenance: postgres.v2OwnerProvenance,
  });
  assert.equal(POSTGRES_V2_DYNAMIC_BOOTSTRAP_EXCEPTION.protection, "definition-and-owner-only");
  assert.match(POSTGRES_V2_DYNAMIC_BOOTSTRAP_EXCEPTION.reason, /does not claim generated SQL byte immutability/i);

  manifest.exceptions = [];
  assert.match(findStorageMigrationManifestErrors({ manifest, sqlite, postgres })[0] ?? "", /exactly match/i);
});

test("captures and locks runtime integrity digests for generated Postgres migrations", () => {
  const v81Digest = "a".repeat(64);
  const v85Digest = "b".repeat(64);
  const registry = extractPostgresMigrationRegistry(
    postgresSource(`
      { version: 81, name: "generated_81", sql: "", integritySha256: "${v81Digest}", batchedStatements: [] },
      { version: 85, name: "generated_85", sql: "", integritySha256: "${v85Digest}", batchedStatements: [] }
    `),
    { requireContiguousFromOne: false },
  );

  assert.equal(registry.migrations[0]?.runtimeIntegritySha256, v81Digest);
  assert.equal(registry.migrations[1]?.runtimeIntegritySha256, v85Digest);
  const lockedMigrations = [
    {
      version: 81,
      name: "scrub_legacy_remote_approval_bearers",
      runtimeIntegritySha256: "4187b1a0cc73330480192ee66650990775c53c35fe2c54a01559ab4af6631b0a",
    },
    {
      version: 85,
      name: "scrub_legacy_remote_approval_bearers_from_effect_results",
      runtimeIntegritySha256: "ef8cc376dbcba14eb6dd496d5cf14be19183096bafcab2ae57395dedae76df74",
    },
  ];
  assert.deepEqual(findPostgresRuntimeIntegrityErrors({ migrations: lockedMigrations }), []);
  for (const [version, invalidDigest] of [
    [81, v81Digest],
    [85, v85Digest],
  ]) {
    const migrations = lockedMigrations.map((migration) =>
      migration.version === version ? { ...migration, runtimeIntegritySha256: invalidDigest } : migration,
    );
    const errors = findPostgresRuntimeIntegrityErrors({ migrations });
    assert.equal(errors.length, 1);
    assert.match(errors[0], new RegExp(`v${version} integrity digest changed`, "i"));
  }
  assert.throws(
    () =>
      extractPostgresMigrationRegistry(
        postgresSource('{ version: 1, name: "generated", sql: "", batchedStatements: [] }'),
      ),
    /batchedStatements.*integritySha256/i,
  );
});

test("semantic ownership proof follows AST nodes, not comments or string decoys", () => {
  const valid = findStorageMigrationSemanticOwnershipErrors({
    postgresMigrationsSource: postgresSource(`
      { version: 1, name: "one", sql: "SELECT 1" },
      { version: 2, name: "canonical_runtime_schema", sql: buildPostgresRuntimeSchemaSql() },
      { version: 3, name: "three", sql: "SELECT 3" },
      { version: 4, name: "four", sql: "SELECT 4" },
      { version: 5, name: "five", sql: "SELECT 5" },
      { version: 6, name: "six", sql: "SELECT 6" },
      { version: 7, name: "canonical_runtime_schema_repairs", sql: \`\${POSTGRES_V7_FROZEN_SCHEMA_SQL}\` }
    `),
    runtimeSchemaSource: `
      import { createSqliteSchemaBlueprint } from "../sqlite.js";
      import { buildPostgresRuntimeSchemaSqlFromBlueprint } from "./runtime-schema.internal.js";
      export function buildPostgresRuntimeSchemaSql() {
        return buildPostgresRuntimeSchemaSqlFromBlueprint(createSqliteSchemaBlueprint());
      }
    `,
    runtimeSchemaInternalSource: `
      export function render(table) {
        return [table.columns, table.indexes, table.foreignKeys, table.seedRows];
      }
    `,
  });
  assert.deepEqual(valid, []);

  const decoysOnly = findStorageMigrationSemanticOwnershipErrors({
    postgresMigrationsSource: `
      // buildPostgresRuntimeSchemaSql()
      const POSTGRES_MIGRATIONS = [
        { version: 2, name: "canonical_runtime_schema", sql: "buildPostgresRuntimeSchemaSql()" },
        { version: 7, name: "canonical_runtime_schema_repairs", sql: "POSTGRES_V7_FROZEN_SCHEMA_SQL" },
      ];
    `,
    runtimeSchemaSource: `
      // createSqliteSchemaBlueprint buildPostgresRuntimeSchemaSqlFromBlueprint
      export function buildPostgresRuntimeSchemaSql() { return "createSqliteSchemaBlueprint()"; }
    `,
    runtimeSchemaInternalSource: 'const decoy = "table.columns table.indexes table.foreignKeys table.seedRows";',
  });

  assert.ok(decoysOnly.length >= 6, `expected ownership failures, got ${JSON.stringify(decoysOnly)}`);
});

test("Postgres v2 owner provenance catches renderer drift that semantic anchors miss", async () => {
  const [postgresSourceText, runtimeSchemaSource, runtimeSchemaInternalSource, sqliteSourceText, sourceFiles] =
    await Promise.all([
      readFile(new URL("../packages/storage/src/postgres/migrations.ts", import.meta.url), "utf8"),
      readFile(new URL("../packages/storage/src/postgres/runtime-schema.ts", import.meta.url), "utf8"),
      readFile(new URL("../packages/storage/src/postgres/runtime-schema.internal.ts", import.meta.url), "utf8"),
      readFile(new URL("../packages/storage/src/sqlite.ts", import.meta.url), "utf8"),
      loadStorageTypeScriptSourceFiles(new URL("../", import.meta.url)),
    ]);
  const sqlite = extractSqliteMigrationRegistry(sqliteSource('{ version: 1, name: "one", up: createOne }'));
  const postgres = extractPostgresMigrationRegistry(postgresSourceText, {
    runtimeSchemaSource,
    runtimeSchemaInternalSource,
    sqliteSource: sqliteSourceText,
    sourceFiles,
  });
  const manifest = createStorageMigrationManifest({ sqlite, postgres });
  const changedRuntimeSchemaInternalSource = runtimeSchemaInternalSource.replace(
    'return statements.join("\\n");',
    'return "DROP TABLE chat_sessions;";',
  );
  assert.notEqual(changedRuntimeSchemaInternalSource, runtimeSchemaInternalSource);
  const changedPostgres = extractPostgresMigrationRegistry(postgresSourceText, {
    runtimeSchemaSource,
    runtimeSchemaInternalSource: changedRuntimeSchemaInternalSource,
    sqliteSource: sqliteSourceText,
    sourceFiles,
  });
  assert.deepEqual(
    findStorageMigrationSemanticOwnershipErrors({
      postgresMigrationsSource: postgresSourceText,
      runtimeSchemaSource,
      runtimeSchemaInternalSource: changedRuntimeSchemaInternalSource,
    }),
    [],
    "the durable owner digest must close paths that shallow semantic anchors cannot",
  );
  assert.match(
    findStorageMigrationManifestErrors({ manifest, sqlite, postgres: changedPostgres })[0] ?? "",
    /owner provenance|resolved behavior digest/i,
  );
  assert.throws(
    () => buildAppendOnlyStorageMigrationManifest({ manifest, sqlite, postgres: changedPostgres }),
    /owner provenance.*drift/i,
  );
});

test("Postgres v2 owner provenance includes blueprint helper source closure", async () => {
  const [postgresSourceText, runtimeSchemaSource, runtimeSchemaInternalSource, sqliteSourceText, sourceFiles] =
    await Promise.all([
      readFile(new URL("../packages/storage/src/postgres/migrations.ts", import.meta.url), "utf8"),
      readFile(new URL("../packages/storage/src/postgres/runtime-schema.ts", import.meta.url), "utf8"),
      readFile(new URL("../packages/storage/src/postgres/runtime-schema.internal.ts", import.meta.url), "utf8"),
      readFile(new URL("../packages/storage/src/sqlite.ts", import.meta.url), "utf8"),
      loadStorageTypeScriptSourceFiles(new URL("../", import.meta.url)),
    ]);
  const sqlite = extractSqliteMigrationRegistry(sqliteSource('{ version: 1, name: "one", up: createOne }'));
  const postgres = extractPostgresMigrationRegistry(postgresSourceText, {
    runtimeSchemaSource,
    runtimeSchemaInternalSource,
    sqliteSource: sqliteSourceText,
    sourceFiles,
  });
  const manifest = createStorageMigrationManifest({ sqlite, postgres });
  const changedSqliteSource = sqliteSourceText.replace(
    "return `idx_${tableName}_${columnPart}_${suffix}`;",
    "return `changed_${tableName}_${columnPart}_${suffix}`;",
  );
  assert.notEqual(changedSqliteSource, sqliteSourceText);
  const changedSourceFiles = new Map(sourceFiles);
  changedSourceFiles.set("packages/storage/src/sqlite.ts", changedSqliteSource);
  const changedPostgres = extractPostgresMigrationRegistry(postgresSourceText, {
    runtimeSchemaSource,
    runtimeSchemaInternalSource,
    sqliteSource: changedSqliteSource,
    sourceFiles: changedSourceFiles,
  });

  assert.equal(
    postgres.v2OwnerProvenance.createSqliteSchemaBlueprintSha256,
    changedPostgres.v2OwnerProvenance.createSqliteSchemaBlueprintSha256,
    "the direct wrapper digest should not absorb unrelated migration-registry source",
  );
  assert.notEqual(
    postgres.v2OwnerProvenance.createSqliteSchemaBlueprintFromDatabaseClosureSha256,
    changedPostgres.v2OwnerProvenance.createSqliteSchemaBlueprintFromDatabaseClosureSha256,
  );
  assert.match(
    findStorageMigrationManifestErrors({ manifest, sqlite, postgres: changedPostgres })[0] ?? "",
    /resolved behavior digest/i,
  );
  assert.throws(
    () => buildAppendOnlyStorageMigrationManifest({ manifest, sqlite, postgres: changedPostgres }),
    /owner provenance.*drift/i,
  );
});

test("Postgres v2 owner closure treats the independently manifested SQLite group array as data", async () => {
  const [postgresSourceText, runtimeSchemaSource, runtimeSchemaInternalSource, sqliteSourceText, sourceFiles] =
    await Promise.all([
      readFile(new URL("../packages/storage/src/postgres/migrations.ts", import.meta.url), "utf8"),
      readFile(new URL("../packages/storage/src/postgres/runtime-schema.ts", import.meta.url), "utf8"),
      readFile(new URL("../packages/storage/src/postgres/runtime-schema.internal.ts", import.meta.url), "utf8"),
      readFile(new URL("../packages/storage/src/sqlite.ts", import.meta.url), "utf8"),
      loadStorageTypeScriptSourceFiles(new URL("../", import.meta.url)),
    ]);
  const sqlite = extractSqliteMigrationRegistry(sqliteSourceText, { sourceFiles });
  const postgres = extractPostgresMigrationRegistry(postgresSourceText, {
    runtimeSchemaSource,
    runtimeSchemaInternalSource,
    sqliteSource: sqliteSourceText,
    sourceFiles,
  });
  const manifest = createStorageMigrationManifest({ sqlite, postgres });
  const syntheticVersion = sqlite.lastVersion + 1;
  const appendedSqliteSource = appendSyntheticSqliteMigrationGroup(sqliteSourceText, {
    version: syntheticVersion,
  });
  const appendedSourceFiles = new Map(sourceFiles);
  appendedSourceFiles.set("packages/storage/src/sqlite.ts", appendedSqliteSource);
  const appendedSqlite = extractSqliteMigrationRegistry(appendedSqliteSource, {
    sourceFiles: appendedSourceFiles,
  });
  const unchangedOwnerPostgres = extractPostgresMigrationRegistry(postgresSourceText, {
    runtimeSchemaSource,
    runtimeSchemaInternalSource,
    sqliteSource: appendedSqliteSource,
    sourceFiles: appendedSourceFiles,
  });

  assert.deepEqual(unchangedOwnerPostgres.v2OwnerProvenance, postgres.v2OwnerProvenance);
  assert.equal(appendedSqlite.migrations.length, sqlite.migrations.length + 1);
  assert.deepEqual(
    appendedSqlite.migrations.at(-1) && {
      version: appendedSqlite.migrations.at(-1).version,
      name: appendedSqlite.migrations.at(-1).name,
      groupName: appendedSqlite.migrations.at(-1).groupName,
    },
    {
      version: syntheticVersion,
      name: "synthetic_append_only_test",
      groupName: "synthetic_append_only_group",
    },
  );
  const updated = buildAppendOnlyStorageMigrationManifest({
    manifest,
    sqlite: appendedSqlite,
    postgres: unchangedOwnerPostgres,
  });
  assert.equal(updated.sources.sqlite.expectedCount, manifest.sources.sqlite.expectedCount + 1);
  assert.equal(updated.sources.sqlite.expectedLastVersion, syntheticVersion);
  assert.deepEqual(updated.exceptions[0].ownerProvenance, manifest.exceptions[0].ownerProvenance);
});

test("append-only updater adds only a contiguous suffix and refuses existing drift", () => {
  const originalSqlite = extractSqliteMigrationRegistry(sqliteSource('{ version: 1, name: "one", up: createOne }'));
  const originalPostgres = extractPostgresWithOwners(
    postgresSource(`
      { version: 1, name: "one", sql: "SELECT 1" },
      { version: 2, name: "canonical_runtime_schema", sql: buildPostgresRuntimeSchemaSql() }
    `),
  );
  const manifest = createStorageMigrationManifest({ sqlite: originalSqlite, postgres: originalPostgres });
  const appendedSqlite = extractSqliteMigrationRegistry(
    sqliteSource(`
    { version: 1, name: "one", up: createOne },
    { version: 2, name: "two", up: createTwo }
  `),
  );
  const appendedPostgres = extractPostgresWithOwners(
    postgresSource(`
      { version: 1, name: "one", sql: "SELECT 1" },
      { version: 2, name: "canonical_runtime_schema", sql: buildPostgresRuntimeSchemaSql() },
      { version: 3, name: "three", sql: "SELECT 3" }
    `),
  );

  const updated = buildAppendOnlyStorageMigrationManifest({
    manifest,
    sqlite: appendedSqlite,
    postgres: appendedPostgres,
  });
  assert.equal(updated.sources.sqlite.expectedCount, 2);
  assert.equal(updated.sources.postgres.expectedLastVersion, 3);
  assert.deepEqual(updated.sources.sqlite.migrations[0], manifest.sources.sqlite.migrations[0]);
  assert.deepEqual(updated.sources.postgres.migrations[0], manifest.sources.postgres.migrations[0]);

  const driftedPostgres = extractPostgresWithOwners(
    postgresSource(`
      { version: 1, name: "one", sql: "SELECT changed" },
      { version: 2, name: "canonical_runtime_schema", sql: buildPostgresRuntimeSchemaSql() },
      { version: 3, name: "three", sql: "SELECT 3" }
    `),
  );
  assert.throws(
    () => buildAppendOnlyStorageMigrationManifest({ manifest, sqlite: appendedSqlite, postgres: driftedPostgres }),
    /existing Postgres migration.*drift/i,
  );
  assert.throws(
    () =>
      buildAppendOnlyStorageMigrationManifest({
        manifest,
        sqlite: appendedSqlite,
        postgres: extractPostgresMigrationRegistry(postgresSource('{ version: 1, name: "one", sql: "SELECT 1" }')),
      }),
    /removed.*Postgres/i,
  );
  const helperDriftSqlite = extractSqliteMigrationRegistry(`
    function createOne(db) { db.exec("SELECT changed"); }
    const SCHEMA_MIGRATION_GROUPS = [{
      name: "canonical",
      migrations: [{ version: 1, name: "one", up: createOne }],
    }];
  `);
  assert.throws(
    () =>
      buildAppendOnlyStorageMigrationManifest({
        manifest,
        sqlite: helperDriftSqlite,
        postgres: originalPostgres,
      }),
    /existing SQLite migration.*drift/i,
  );
});

test("current registries and checked-in manifest cover every migration exactly", async () => {
  const [
    sqliteSourceText,
    postgresSourceText,
    runtimeSchemaSource,
    runtimeSchemaInternalSource,
    manifestText,
    sourceFiles,
  ] = await Promise.all([
    readFile(new URL("../packages/storage/src/sqlite.ts", import.meta.url), "utf8"),
    readFile(new URL("../packages/storage/src/postgres/migrations.ts", import.meta.url), "utf8"),
    readFile(new URL("../packages/storage/src/postgres/runtime-schema.ts", import.meta.url), "utf8"),
    readFile(new URL("../packages/storage/src/postgres/runtime-schema.internal.ts", import.meta.url), "utf8"),
    readFile(new URL("./verification/baselines/storage-migrations.json", import.meta.url), "utf8"),
    loadStorageTypeScriptSourceFiles(new URL("../", import.meta.url)),
  ]);
  const sqlite = extractSqliteMigrationRegistry(sqliteSourceText, { sourceFiles });
  const postgres = extractPostgresMigrationRegistry(postgresSourceText, {
    runtimeSchemaSource,
    runtimeSchemaInternalSource,
    sqliteSource: sqliteSourceText,
    sourceFiles,
  });
  const manifest = JSON.parse(manifestText);

  // These reviewed literals are intentionally independent from the generated
  // manifest so an accidental registry-plus-manifest edit cannot self-certify.
  assert.equal(sqlite.migrations.length, 308);
  assert.deepEqual([sqlite.firstVersion, sqlite.lastVersion], [1, 308]);
  assert.equal(postgres.migrations.length, 262);
  assert.deepEqual([postgres.firstVersion, postgres.lastVersion], [1, 262]);
  assert.equal(sqlite.migrations.at(-1)?.name, "agent_notes");
  assert.equal(postgres.migrations.at(-1)?.name, "agent_notes");
  assert.equal(sqlite.migrations.at(-2)?.name, "chat_project_preferred_agents");
  assert.equal(postgres.migrations.at(-2)?.name, "chat_project_preferred_agents");
  assert.equal(sqlite.migrations.at(-3)?.name, "agent_activity");
  assert.equal(postgres.migrations.at(-3)?.name, "agent_activity");
  assert.equal(sqlite.migrations.at(-4)?.name, "agent_tests");
  assert.equal(postgres.migrations.at(-4)?.name, "agent_tests");
  assert.equal(sqlite.migrations.at(-5)?.name, "agent_profile_appearance");
  assert.equal(postgres.migrations.at(-5)?.name, "agent_profile_appearance");
  assert.equal(sqlite.migrations.at(-6)?.name, "agent_profile_model_limits");
  assert.equal(postgres.migrations.at(-6)?.name, "agent_profile_model_limits");
  assert.equal(sqlite.migrations.at(-7)?.name, "agent_profile_access");
  assert.equal(postgres.migrations.at(-7)?.name, "agent_profile_access");
  assert.equal(sqlite.migrations.at(-8)?.name, "agent_runtime");
  assert.equal(postgres.migrations.at(-8)?.name, "agent_runtime");
  assert.equal(sqlite.migrations.at(-9)?.name, "agent_profile_revisions");
  assert.equal(postgres.migrations.at(-9)?.name, "agent_profile_revisions");
  assert.equal(sqlite.migrations.at(-10)?.name, "chat_work_claims");
  assert.equal(postgres.migrations.at(-10)?.name, "chat_work_claims");
  assert.equal(sqlite.migrations.at(-11)?.name, "chat_goal_runs");
  assert.equal(postgres.migrations.at(-11)?.name, "chat_goal_runs");
  assert.equal(sqlite.migrations.at(-12)?.name, "chat_background_helpers");
  assert.equal(postgres.migrations.at(-12)?.name, "chat_background_helpers");
  assert.equal(sqlite.migrations.at(-13)?.name, "memory_recall_word_forms");
  assert.equal(postgres.migrations.at(-13)?.name, "memory_recall_word_forms");
  assert.equal(sqlite.migrations.at(-14)?.name, "commitment_settled_delete");
  assert.equal(postgres.migrations.at(-14)?.name, "commitment_settled_delete");
  assert.equal(sqlite.migrations.at(-15)?.name, "remembered_approval_grants");
  assert.equal(postgres.migrations.at(-15)?.name, "governed_lifecycle_requirement_convergence");
  assert.equal(postgres.migrations.at(-16)?.name, "remembered_approval_grants");
  assert.equal(sqlite.migrations.at(-16)?.name, "trigger_storage_convergence");
  assert.equal(postgres.migrations.at(-17)?.name, "trigger_storage_convergence");
  assert.equal(sqlite.migrations.at(-17)?.name, "trigger_storage");
  assert.equal(postgres.migrations.at(-18)?.name, "trigger_storage");
  assert.equal(sqlite.migrations.at(-18)?.name, "chat_stream_sequence_reconcile");
  assert.equal(postgres.migrations.at(-19)?.name, "chat_stream_sequence_reconcile");
  assert.equal(sqlite.migrations.at(-19)?.name, "chat_stream_sequence_backfill");
  assert.equal(postgres.migrations.at(-20)?.name, "chat_stream_sequence_backfill");
  assert.equal(sqlite.migrations.find((record) => record.version === 288)?.name, "learning_schema_convergence");
  assert.equal(postgres.migrations.find((record) => record.version === 241)?.name, "learning_schema_convergence");
  assert.equal(sqlite.migrations.find((record) => record.version === 287)?.name, "canonical_memory_note_origins");
  assert.equal(postgres.migrations.find((record) => record.version === 240)?.name, "canonical_memory_note_origins");
  assert.equal(sqlite.migrations.find((record) => record.version === 286)?.name, "prompt_pack_pre_work_watch_bindings");
  assert.equal(
    postgres.migrations.find((record) => record.version === 239)?.name,
    "prompt_pack_pre_work_watch_bindings",
  );
  assert.equal(sqlite.migrations.find((record) => record.version === 285)?.name, "improvement_watch_evidence");
  assert.equal(postgres.migrations.find((record) => record.version === 238)?.name, "improvement_watch_evidence");
  assert.equal(sqlite.migrations.find((record) => record.version === 282)?.name, "scoped_memory_claim_identity");
  assert.equal(postgres.migrations.find((record) => record.version === 235)?.name, "scoped_memory_claim_identity");
  assert.equal(sqlite.migrations.find((record) => record.version === 281)?.name, "skill_hub_remove_operation_kind");
  assert.equal(
    postgres.migrations.find((record) => record.version === 234)?.name,
    "commitment_and_routed_context_schema_convergence",
  );
  assert.equal(postgres.migrations.find((record) => record.version === 233)?.name, "skill_hub_remove_operation_kind");
  assert.equal(sqlite.migrations.find((record) => record.version === 280)?.name, "managed_project_file_revisions");
  assert.equal(sqlite.migrations.find((record) => record.version === 279)?.name, "chat_session_approval_modes");
  assert.equal(sqlite.migrations.find((record) => record.version === 278)?.name, "chat_artifact_render_receipts");
  assert.equal(sqlite.migrations.find((record) => record.version === 277)?.name, "model_comparison_execution_claims");
  assert.equal(
    sqlite.migrations.find((record) => record.version === 276)?.name,
    "mobile_push_approval_already_resolved_classification",
  );
  assert.equal(sqlite.migrations.find((record) => record.version === 275)?.name, "reset_chat_review_depth");
  assert.equal(sqlite.migrations.find((record) => record.version === 274)?.name, "plugin_install_change_plans");
  assert.equal(sqlite.migrations.find((record) => record.version === 273)?.name, "purge_integration_plugin_records");
  assert.equal(sqlite.migrations.find((record) => record.version === 272)?.name, "chat_turn_traces_reasoning_text");
  assert.equal(sqlite.migrations.find((record) => record.version === 271)?.name, "connector_install_change_plans");
  assert.equal(sqlite.migrations.find((record) => record.version === 270)?.name, "chat_turn_traces_user_message_index");
  assert.equal(sqlite.migrations.find((record) => record.version === 268)?.name, "external_side_effect_replay_record");
  assert.equal(sqlite.migrations.find((record) => record.version === 267)?.name, "pause_dormant_no_agent_cron_jobs");
  assert.equal(sqlite.migrations.find((record) => record.version === 266)?.name, "mail_drafts");
  assert.equal(sqlite.migrations.find((record) => record.version === 265)?.name, "mutation_idempotency_dispatch_fence");
  assert.equal(
    sqlite.migrations.find((record) => record.version === 264)?.name,
    "session_control_unique_index_authority",
  );
  assert.equal(
    sqlite.migrations.find((record) => record.version === 263)?.name,
    "approval_execution_linkage_index_sort_convergence",
  );
  assert.equal(sqlite.migrations.find((record) => record.version === 262)?.name, "approval_execution_linkage_index");
  assert.equal(
    sqlite.migrations.find((record) => record.version === 253)?.name,
    "purge_credential_route_idempotency_payload_hashes",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 218)?.name,
    "citadel_vault_chamber_keys_schema_convergence",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 229)?.name,
    "chat_routed_context_namespace_convergence",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 225)?.name,
    "mobile_push_approval_already_resolved_classification",
  );
  assert.equal(postgres.migrations.find((record) => record.version === 224)?.name, "reset_chat_review_depth");
  assert.equal(postgres.migrations.find((record) => record.version === 223)?.name, "plugin_install_change_plans");
  assert.equal(postgres.migrations.find((record) => record.version === 222)?.name, "purge_integration_plugin_records");
  assert.equal(postgres.migrations.find((record) => record.version === 221)?.name, "chat_turn_traces_reasoning_text");
  assert.equal(postgres.migrations.find((record) => record.version === 220)?.name, "connector_install_change_plans");
  assert.equal(
    postgres.migrations.find((record) => record.version === 219)?.name,
    "chat_turn_traces_user_message_index",
  );
  assert.equal(postgres.migrations.find((record) => record.version === 217)?.name, "citadel_vault_chamber_keys");
  assert.equal(
    postgres.migrations.find((record) => record.version === 216)?.name,
    "external_side_effect_replay_record",
  );
  assert.equal(postgres.migrations.find((record) => record.version === 215)?.name, "pause_dormant_no_agent_cron_jobs");
  assert.equal(postgres.migrations.find((record) => record.version === 214)?.name, "mail_drafts_schema_convergence");
  assert.equal(postgres.migrations.find((record) => record.version === 213)?.name, "mail_drafts");
  assert.equal(
    postgres.migrations.find((record) => record.version === 212)?.name,
    "mutation_idempotency_dispatch_fence",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 211)?.name,
    "session_control_unique_index_authority",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 210)?.name,
    "approval_execution_linkage_index_sort_convergence",
  );
  assert.equal(postgres.migrations.find((record) => record.version === 209)?.name, "approval_execution_linkage_index");
  assert.equal(
    postgres.migrations.find((record) => record.version === 200)?.name,
    "channel_guided_setup_schema_shape_convergence",
  );
  assert.equal(sqlite.migrations.find((record) => record.version === 261)?.name, "cron_creator_authority");
  assert.equal(postgres.migrations.find((record) => record.version === 208)?.name, "cron_creator_authority");
  assert.equal(sqlite.migrations.find((record) => record.version === 254)?.name, "chat_provider_fallback_preference");
  assert.equal(postgres.migrations.find((record) => record.version === 201)?.name, "chat_provider_fallback_preference");
  assert.equal(sqlite.migrations.find((record) => record.version === 255)?.name, "chat_turn_feature_references");
  assert.equal(postgres.migrations.find((record) => record.version === 202)?.name, "chat_turn_feature_references");
  assert.equal(
    postgres.migrations.find((record) => record.version === 199)?.name,
    "purge_credential_route_idempotency_payload_hashes",
  );
  assert.equal(
    sqlite.migrations.find((record) => record.version === 251)?.name,
    "delegation_step_instruction_snapshots",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 197)?.name,
    "delegation_step_instruction_snapshots",
  );
  assert.equal(
    sqlite.migrations.find((record) => record.version === 252)?.name,
    "channel_guided_setup_evidence_and_oauth_attempts",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 198)?.name,
    "channel_guided_setup_evidence_and_oauth_attempts",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 195)?.name,
    "remote_worker_runtime_install_evidence",
  );
  assert.equal(
    sqlite.migrations.find((record) => record.version === 249)?.name,
    "remote_worker_native_policy_reservations",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 194)?.name,
    "remote_worker_native_policy_reservations",
  );
  assert.equal(sqlite.migrations.find((record) => record.version === 248)?.name, "remote_worker_native_file_transfers");
  assert.equal(
    postgres.migrations.find((record) => record.version === 193)?.name,
    "remote_worker_native_file_transfers",
  );
  assert.equal(
    sqlite.migrations.find((record) => record.version === 246)?.name,
    "remote_worker_runtime_output_evidence",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 191)?.name,
    "remote_worker_runtime_output_evidence",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 62)?.name,
    "chat_delegation_step_degraded_handoff_repairs",
  );
  assert.ok(
    sqlite.migrations.every((record) => /^[a-f0-9]{64}$/.test(record.implementationSha256)),
    "every SQLite migration must lock its executable up implementation/source closure",
  );
  assert.match(postgres.migrations.find((record) => record.version === 7)?.sqlPayloadSha256 ?? "", /^[a-f0-9]{64}$/);
  assert.equal(
    postgres.migrations.find((record) => record.version === 245)?.runtimeIntegritySha256,
    "62157351f76efd41d33395513d90506a0e922f1e80e7863243fb98e694880164",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 246)?.runtimeIntegritySha256,
    "5b60b1e0f15e173e0350a36c6773ed5591ca64e34130992cec989de55aa5da44",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 247)?.runtimeIntegritySha256,
    "55599dcade8053c8ad638d34580ec4a789b2aab7b088d66a8c9cd3bbf6089e06",
  );
  assert.equal(postgres.migrations.find((record) => record.version === 2)?.sqlPayloadSha256, undefined);
  assert.deepEqual(
    postgres.migrations.filter((record) => !record.sqlPayloadSha256).map((record) => record.version),
    [
      2, 119, 120, 121, 122, 134, 135, 136, 137, 138, 140, 141, 145, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156,
      157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 176, 177, 178, 179,
      180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191, 192, 193, 194, 195, 196, 198, 200, 204, 205, 206, 207,
      209, 210, 211, 213, 214, 215, 217, 218, 220, 223, 224, 225, 226, 227, 228, 229, 230, 231, 233, 235, 236, 237, 238,
      239, 240, 242, 243, 244, 245, 246, 249, 250, 251, 252, 253, 254, 255, 256, 257, 258, 259, 260, 262,
    ],
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 209)?.runtimeIntegritySha256,
    "f9bd51adefcc6f27142334b99af3d291bcef33d802005d5d7e6b16960e7b709d",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 210)?.runtimeIntegritySha256,
    "fd9d22a3cccbb824e727517aabe5987a00fdd1936a7c3dd276724cbef47543b8",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 211)?.runtimeIntegritySha256,
    "3a9f7bc1529c9024d79436b5f9926231b3067d8ecb10814f5eb37d3adac4346e",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 212)?.runtimeIntegritySha256,
    "f3fb771dfc2a5c4e4c1517208cb6598bc006e7ef4622a8f689d28a539b20e562",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 213)?.runtimeIntegritySha256,
    "28ee54b9449bc3b136cea4be2767546aea30d108e986c8b542b77b96808072b1",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 214)?.runtimeIntegritySha256,
    "17014e5475fc236af54039b995f07f527804e014b8e712fb2ee05f43f1b23cdb",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 215)?.runtimeIntegritySha256,
    "a8601087087845ba7deafc8fc55e1d631cb369ba423ab956e700b142ffa6d385",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 216)?.runtimeIntegritySha256,
    "1368d55a32906a665fd9209b3346e9667242b705d200a2fc19238a462f65649d",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 217)?.runtimeIntegritySha256,
    "2f6d9ffdd937e4445c7fde3f3b0ec13a97e6fe83143e81f3d8fc28aeaa32ae1a",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 218)?.runtimeIntegritySha256,
    "a80c3efa7adb6246a127793838e95491c974f429c67045a7edf8384cbed8a7aa",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 219)?.runtimeIntegritySha256,
    "10c9319a7fa04be0c6adf099d1a6d3d0a999f4b452b861268e4ea78b6d7ddc5b",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 220)?.runtimeIntegritySha256,
    "f7e015be2dbf1b2b9cbbda4f2331b6de14d35365aa05bb75d41af9896f4d1964",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 221)?.runtimeIntegritySha256,
    "def735ddf240477f99514b1cb7832104fc39be55ce831a8b96cd0331253ab47f",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 222)?.runtimeIntegritySha256,
    "e501080db7b5b71c6942cc47d41f02e0cde4364dcf7a804fd4b4edc0784f6ec9",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 223)?.runtimeIntegritySha256,
    "65aa2f48688d429fe57c21a721a6d328bff49fa30577ec1ce612c30a26155269",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 224)?.runtimeIntegritySha256,
    "90755f8452ff43ef7527bed0e7d77311fdaaf271da4e524bde3227f42bbcdbf5",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 225)?.runtimeIntegritySha256,
    "b1979cede74743f05a3db7f43b5757d75ed0e1890bcb9455312096c1ab2808f9",
  );
  assert.equal(postgres.migrations.find((record) => record.version === 226)?.name, "model_comparison_execution_claims");
  assert.equal(postgres.migrations.find((record) => record.version === 227)?.name, "chat_artifact_render_receipts");
  const linkageRepair = postgres.migrations.find((record) => record.version === 228);
  assert.equal(linkageRepair?.name, "approval_execution_linkage_json_compatibility");
  assert.equal(
    linkageRepair?.runtimeIntegritySha256,
    "490cbe67cb9d9d250888f2048d6324061fdbde9c1f1aa8565bdbb80431bca934",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 226)?.runtimeIntegritySha256,
    "57b9918c696e86a6718db926fb4a05c48d0af3867691d56783ea6532db8005a1",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 227)?.runtimeIntegritySha256,
    "4879d43e86211964076a920213605aa9b32029d431a6f89ca83bf8a6fd701217",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 230)?.runtimeIntegritySha256,
    "d780c90f177e49600b3464a99a3ae30d5909a3b85b71d633a379836f305ba596",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 231)?.runtimeIntegritySha256,
    "6398f01c5a09d4089955e775dc16cb420d08cf06639c689f73a11cf951bc1dc2",
  );
  assert.equal(postgres.migrations.find((record) => record.version === 231)?.name, "managed_project_file_revisions");
  assert.equal(
    postgres.migrations.find((record) => record.version === 232)?.runtimeIntegritySha256,
    "a0e564660459fcfb4846661dc4905abbaac38835a88dd6ab47d46719627d8139",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 233)?.runtimeIntegritySha256,
    "e96e1d832500daef2d69ae95ef6072d79e9f6540eeccb57e83168afb21dfe30d",
  );
  assert.equal(postgres.migrations.find((record) => record.version === 63)?.name, "citadel_tables_backfill");
  assert.equal(
    postgres.migrations.find((record) => record.version === 81)?.runtimeIntegritySha256,
    "4187b1a0cc73330480192ee66650990775c53c35fe2c54a01559ab4af6631b0a",
  );
  assert.equal(
    postgres.migrations.find((record) => record.version === 85)?.runtimeIntegritySha256,
    "ef8cc376dbcba14eb6dd496d5cf14be19183096bafcab2ae57395dedae76df74",
  );
  assert.deepEqual(findStorageMigrationManifestErrors({ manifest, sqlite, postgres }), []);

  const publishedCompoundV124Manifest = structuredClone(manifest);
  publishedCompoundV124Manifest.sources.postgres.migrations = [
    ...publishedCompoundV124Manifest.sources.postgres.migrations.filter((record) => record.version < 124),
    {
      version: 124,
      name: "compound_engineering_foundation",
      definitionSha256: "32428972c5367e170437582e8387523a113ce61421487ac948ed6ac51a695ee1",
      sqlPayloadSha256: "49dee07d50a51c8160ab41f5e854f83cf0c92256f893ea3ceabf6b4701c1fa52",
    },
  ];
  publishedCompoundV124Manifest.sources.postgres.expectedCount = 124;
  publishedCompoundV124Manifest.sources.postgres.expectedLastVersion = 124;
  publishedCompoundV124Manifest.sources.sqlite.migrations = [
    ...publishedCompoundV124Manifest.sources.sqlite.migrations.filter((record) => record.version < 181),
    {
      version: 181,
      name: "compound_engineering_foundation",
      groupName: "canonical",
      definitionSha256: "7106cb1b51eb515a2328b183f40b53e532f9bf71d86b97d9930f28ec0195140d",
      implementationSha256: "940ebc26dcd2dd5ce4eefdc9eb5f1eeee6144b70287a86bad81e32ebde8719e0",
    },
  ];
  publishedCompoundV124Manifest.sources.sqlite.expectedCount = 181;
  publishedCompoundV124Manifest.sources.sqlite.expectedLastVersion = 181;

  const lineageErrors = findStorageMigrationLineageErrors({
    baseManifest: publishedCompoundV124Manifest,
    sqlite,
    postgres,
  });
  assert.equal(lineageErrors.length, 1);
  assert.match(lineageErrors[0], /Existing SQLite migration v181 drifted/);
  assert.match(lineageErrors[0], /immutable base manifest/);

  const publishedPostgresV124Manifest = structuredClone(manifest);
  publishedPostgresV124Manifest.sources.postgres = structuredClone(publishedCompoundV124Manifest.sources.postgres);
  const postgresLineageErrors = findStorageMigrationLineageErrors({
    baseManifest: publishedPostgresV124Manifest,
    sqlite,
    postgres,
  });
  assert.equal(postgresLineageErrors.length, 1);
  assert.match(postgresLineageErrors[0], /Existing Postgres migration v124 drifted/);
  assert.match(postgresLineageErrors[0], /immutable base manifest/);
});

test("package scripts expose verification and an append-only manifest updater", async () => {
  const [packageJsonSource, workflowSource, verifierSource, updaterSource] = await Promise.all([
    readFile(new URL("../package.json", import.meta.url), "utf8"),
    readFile(new URL("../.github/workflows/verification-fast.yml", import.meta.url), "utf8"),
    readFile(new URL("./verify-storage-migration-parity.mjs", import.meta.url), "utf8"),
    readFile(new URL("./update-storage-migration-manifest.mjs", import.meta.url), "utf8"),
  ]);
  const packageJson = JSON.parse(packageJsonSource);
  const verifyCommand = packageJson.scripts?.["verify:storage:migration-parity"];
  const updateCommand = packageJson.scripts?.["update:storage:migration-manifest"];

  assert.equal(typeof verifyCommand, "string");
  assert.equal(typeof updateCommand, "string");
  assert.match(updateCommand, /update-storage-migration-manifest\.mjs/);
  const buildIndex = verifyCommand.indexOf("pnpm --filter @goatcitadel/contracts build");
  const sourceTestIndex = verifyCommand.indexOf("tsx --test src/postgres-migration-integrity.test.ts");
  assert.ok(buildIndex >= 0, "migration parity must build the contracts runtime dependency");
  assert.ok(sourceTestIndex > buildIndex, "contracts must be built before the source-level integrity test");
  assert.match(verifyCommand, /tsx --test src\/postgres-runtime-schema\.test\.ts/);
  assert.match(workflowSource, /fetch-depth:\s*0/);
  assert.match(workflowSource, /GOATCITADEL_STORAGE_MIGRATION_BASE_REF/);
  assert.match(workflowSource, /github\.ref == 'refs\/heads\/main'/);
  assert.match(verifierSource, /findStorageMigrationLineageErrors/);
  assert.match(updaterSource, /findStorageMigrationLineageErrors/);
});

test("lineage loader avoids comparing the candidate manifest to itself", async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), "goatcitadel-lineage-"));
  const manifestPath = path.join(repo, "scripts", "verification", "baselines", "storage-migrations.json");
  const git = (args) => execFileAsync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
  const writeManifest = async (marker) => {
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, `${JSON.stringify({ marker })}\n`, "utf8");
  };

  try {
    await git(["init"]);
    await git(["config", "user.email", "lineage@example.test"]);
    await git(["config", "user.name", "Lineage Test"]);
    await writeManifest("base");
    await git(["add", "."]);
    await git(["commit", "-m", "base"]);
    const { stdout: baseStdout } = await git(["rev-parse", "HEAD"]);
    const baseSha = baseStdout.trim();

    await writeManifest("candidate");
    await git(["add", "."]);
    await git(["commit", "-m", "candidate"]);
    const { stdout: headStdout } = await git(["rev-parse", "HEAD"]);
    const headSha = headStdout.trim();
    await git(["update-ref", "refs/remotes/origin/main", headSha]);

    const fallback = await loadStorageMigrationBaseManifest({ repoRoot: repo });
    assert.equal(fallback?.ref, baseSha);
    assert.equal(fallback?.manifest.marker, "base");

    await assert.rejects(
      loadStorageMigrationBaseManifest({ repoRoot: repo, explicitRef: headSha }),
      /resolves to the candidate HEAD/,
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

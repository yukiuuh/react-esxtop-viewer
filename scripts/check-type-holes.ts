import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { TYPE_HOLE_RULES, TypeHoleAuditReport, TypeHoleFinding, TypeHoleRule } from "../perf/types";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const SOURCE_DIRECTORIES = ["src", "perf", "tests", "scripts"];
const SOURCE_FILES = ["vite.config.ts"];

export interface TypeHoleAuditOptions {
  readonly rootDirectory: string;
  readonly mode: TypeHoleAuditReport["mode"];
}

interface CliOptions extends TypeHoleAuditOptions {
  readonly outputPath: string;
}

export const shouldFailTypeHoleAudit = (report: TypeHoleAuditReport): boolean =>
  report.mode === "enforce" && report.findingCount >= 1;

const toPortablePath = (path: string): string => path.split(sep).join("/");

const isMissingPathError = (error: Error): boolean => "code" in error && error.code === "ENOENT";

const collectSourceFiles = async (rootDirectory: string): Promise<readonly string[]> => {
  const collected: string[] = [];

  const visitDirectory = async (directory: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error instanceof Error && isMissingPathError(error)) return;
      throw error;
    }

    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visitDirectory(path);
      } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) {
        collected.push(path);
      }
    }
  };

  for (const directory of SOURCE_DIRECTORIES) {
    await visitDirectory(join(rootDirectory, directory));
  }

  for (const file of SOURCE_FILES) {
    const path = join(rootDirectory, file);
    try {
      await readFile(path, "utf8");
      collected.push(path);
    } catch (error) {
      if (!(error instanceof Error && isMissingPathError(error))) throw error;
    }
  }

  return [...new Set(collected)].sort((left, right) => left.localeCompare(right));
};

const scriptKindFor = (filePath: string): ts.ScriptKind =>
  filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;

const sourceLine = (sourceFile: ts.SourceFile, position: number): string => {
  const location = sourceFile.getLineAndCharacterOfPosition(position);
  return sourceFile.text.split(/\r?\n/u)[location.line]?.trim() ?? "";
};

const createFinding = (
  rule: TypeHoleRule,
  file: string,
  sourceFile: ts.SourceFile,
  position: number,
): TypeHoleFinding => {
  const location = sourceFile.getLineAndCharacterOfPosition(position);
  return {
    rule,
    file,
    line: location.line + 1,
    column: location.character + 1,
    excerpt: sourceLine(sourceFile, position),
  };
};

const assertionExpression = (node: ts.Node): node is ts.AsExpression | ts.TypeAssertion =>
  ts.isAsExpression(node) || ts.isTypeAssertionExpression(node);

const unwrapParentheses = (expression: ts.Expression): ts.Expression => {
  let current = expression;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
};

const hasDeclareModifier = (node: ts.ModuleDeclaration): boolean =>
  node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) ?? false;

const isBareAmbientModule = (node: ts.ModuleDeclaration): boolean => {
  if (!hasDeclareModifier(node) || !ts.isStringLiteral(node.name)) return false;
  if (node.body === undefined) return true;
  return ts.isModuleBlock(node.body) && node.body.statements.length === 0;
};

const scanAst = (
  sourceFile: ts.SourceFile,
  portablePath: string,
  findings: TypeHoleFinding[],
): void => {
  const visit = (node: ts.Node): void => {
    const position = node.getStart(sourceFile);
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      findings.push(createFinding("any-keyword", portablePath, sourceFile, position));
    }
    if (node.kind === ts.SyntaxKind.UnknownKeyword) {
      findings.push(createFinding("unknown-keyword", portablePath, sourceFile, position));
    }
    if (ts.isAsExpression(node)) {
      if (node.type.kind === ts.SyntaxKind.AnyKeyword) {
        findings.push(
          createFinding("as-any", portablePath, sourceFile, node.type.getStart(sourceFile)),
        );
      }
      if (node.type.kind === ts.SyntaxKind.UnknownKeyword) {
        findings.push(
          createFinding("as-unknown", portablePath, sourceFile, node.type.getStart(sourceFile)),
        );
      }
    }
    if (assertionExpression(node) && assertionExpression(unwrapParentheses(node.expression))) {
      findings.push(createFinding("double-assertion", portablePath, sourceFile, position));
    }
    if (ts.isModuleDeclaration(node) && isBareAmbientModule(node)) {
      findings.push(createFinding("bare-ambient-module", portablePath, sourceFile, position));
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
};

const scanSuppressionComments = (
  sourceFile: ts.SourceFile,
  portablePath: string,
  findings: TypeHoleFinding[],
): void => {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    sourceFile.languageVariant,
    sourceFile.text,
  );
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const comment = scanner.getTokenText();
      const commentStart = scanner.getTokenPos();
      for (const [directive, rule] of [
        ["@ts-ignore", "ts-ignore"],
        ["@ts-expect-error", "ts-expect-error"],
      ] satisfies readonly (readonly [string, TypeHoleRule])[]) {
        let offset = comment.indexOf(directive);
        while (offset >= 0) {
          findings.push(createFinding(rule, portablePath, sourceFile, commentStart + offset));
          offset = comment.indexOf(directive, offset + directive.length);
        }
      }
    }
    token = scanner.scan();
  }
};

export const auditTypeHoles = async ({
  rootDirectory,
  mode,
}: TypeHoleAuditOptions): Promise<TypeHoleAuditReport> => {
  const absoluteRoot = resolve(rootDirectory);
  const sourceFiles = await collectSourceFiles(absoluteRoot);
  const findings: TypeHoleFinding[] = [];

  for (const filePath of sourceFiles) {
    const sourceText = await readFile(filePath, "utf8");
    const portablePath = toPortablePath(relative(absoluteRoot, filePath));
    const sourceFile = ts.createSourceFile(
      portablePath,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      scriptKindFor(filePath),
    );
    scanAst(sourceFile, portablePath, findings);
    scanSuppressionComments(sourceFile, portablePath, findings);
  }

  findings.sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      left.line - right.line ||
      left.column - right.column ||
      left.rule.localeCompare(right.rule),
  );

  return {
    generatedAt: new Date().toISOString(),
    mode,
    scannedFileCount: sourceFiles.length,
    findingCount: findings.length,
    counts: TYPE_HOLE_RULES.map((rule) => ({
      rule,
      count: findings.filter((finding) => finding.rule === rule).length,
    })),
    findings,
  };
};

const readArgument = (args: readonly string[], name: string): string | null => {
  const index = args.indexOf(name);
  return index >= 0 ? (args[index + 1] ?? null) : null;
};

export const resolveTypeHoleMode = (args: readonly string[]): TypeHoleAuditReport["mode"] => {
  const requestedMode = readArgument(args, "--mode");
  if (requestedMode !== null && requestedMode !== "audit" && requestedMode !== "enforce") {
    throw new Error(`Unsupported type-hole mode: ${requestedMode}`);
  }
  return requestedMode === "audit" && !args.includes("--enforce") ? "audit" : "enforce";
};

const parseCliOptions = (args: readonly string[]): CliOptions => {
  const rootDirectory = resolve(readArgument(args, "--root") ?? process.cwd());
  const requestedOutput = readArgument(args, "--output") ?? ".perf/type-holes.json";
  return {
    rootDirectory,
    mode: resolveTypeHoleMode(args),
    outputPath: resolve(rootDirectory, requestedOutput),
  };
};

const runCli = async (): Promise<void> => {
  const options = parseCliOptions(process.argv.slice(2));
  const report = await auditTypeHoles(options);
  await mkdir(dirname(options.outputPath), { recursive: true });
  await writeFile(options.outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  for (const count of report.counts) {
    console.log(`${count.rule}: ${count.count}`);
  }
  console.log(
    `${report.mode.toUpperCase()}: ${report.findingCount} type holes across ${report.scannedFileCount} files (${toPortablePath(relative(options.rootDirectory, options.outputPath))})`,
  );

  if (shouldFailTypeHoleAudit(report)) process.exitCode = 1;
};

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  runCli().catch((error) => {
    console.error(error instanceof Error ? error.message : "Type-hole audit failed");
    process.exitCode = 1;
  });
}

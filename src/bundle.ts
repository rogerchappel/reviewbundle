import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { ReviewBundleError } from "./errors.js";
import { collectGitSnapshot, readHeadFile, readIndexFile, resolveGitRoot } from "./git.js";
import { stableJson } from "./json.js";
import { createManifest } from "./manifest.js";
import { resolveInside, snapshotPathFor } from "./path-utils.js";
import { scanPaths, isBlockedPath, redactContent } from "./redaction.js";
import { renderSummary } from "./summary.js";
import type { BundleManifest, BundleResult, CliOptions } from "./types.js";

export async function createBundle(options: CliOptions): Promise<BundleResult> {
  const outputDir = path.resolve(options.outputDir);
  const repoRoot = await resolveGitRoot(options.repoPath);
  const excludedOutput = path.relative(repoRoot, outputDir);
  const snapshot = await collectGitSnapshot(
    options.repoPath,
    options.mode,
    options.base,
    excludedOutput && !excludedOutput.startsWith(".." + path.sep) && !path.isAbsolute(excludedOutput) ? outputDir : undefined
  );
  const redactions = scanPaths(snapshot.files, options.allowSecretPaths);
  const blocked = redactions.filter((finding) => finding.severity === "block");

  if (options.check) {
    return {
      outputDir: options.outputDir,
      filesIncluded: snapshot.files.length - blocked.length,
      filesOmitted: blocked.length,
      blocked,
      warnings: redactions.filter((finding) => finding.severity === "warn")
    };
  }

  if (blocked.length > 0) {
    throw new ReviewBundleError("Refusing to bundle blocked paths. Re-run with --check for details.");
  }

  if (options.force) {
    assertSafeForceOutput(repoRoot, outputDir);
    await rm(outputDir, { recursive: true, force: true });
  } else if (await pathExists(outputDir)) {
    throw new ReviewBundleError("Output directory already exists. Use --force to replace it: " + outputDir);
  }
  await mkdir(outputDir, { recursive: false });
  await mkdir(path.join(outputDir, "changed-files"), { recursive: true });

  const files = await writeSnapshots(snapshot.root, outputDir, snapshot.files, redactions, options.maxFileBytes, options.mode);
  const manifest = createManifest(snapshot, options, redactions, files);

  await writeFile(path.join(outputDir, "diff.patch"), snapshot.diff, "utf8");
  await writeFile(path.join(outputDir, "manifest.json"), stableJson(manifest), "utf8");
  await writeFile(path.join(outputDir, "redaction-report.json"), stableJson({ findings: redactions }), "utf8");
  await writeFile(path.join(outputDir, "summary.md"), renderSummary(manifest), "utf8");

  return {
    outputDir,
    filesIncluded: files.filter((file) => file.snapshot).length,
    filesOmitted: files.filter((file) => file.omitted).length,
    blocked,
    warnings: redactions.filter((finding) => finding.severity === "warn"),
    manifest
  };
}

function assertSafeForceOutput(repoRoot: string, outputDir: string): void {
  const relative = path.relative(repoRoot, outputDir);
  const root = path.parse(outputDir).root;
  const isWithinRepository = !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
  if (outputDir === root || outputDir === repoRoot) {
    throw new ReviewBundleError("Refusing --force for filesystem roots or the repository directory: " + outputDir);
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function writeSnapshots(
  repoRoot: string,
  outputDir: string,
  changedFiles: BundleManifest["files"],
  redactions: ReturnType<typeof scanPaths>,
  maxFileBytes: number,
  mode: CliOptions["mode"]
): Promise<BundleManifest["files"]> {
  const files: BundleManifest["files"] = [];

  for (const file of changedFiles) {
    if (file.kind === "deleted") {
      files.push({ path: file.path, oldPath: file.oldPath, status: file.status, kind: file.kind, omitted: "deleted" });
      continue;
    }

    if (isBlockedPath(file.path, redactions)) {
      files.push({ path: file.path, oldPath: file.oldPath, status: file.status, kind: file.kind, omitted: "redacted" });
      continue;
    }

    const contents =
      mode === "staged"
        ? await readIndexFile(repoRoot, file.path)
        : mode === "branch"
          ? await readHeadFile(repoRoot, file.path)
          : await readWorkingTreeFile(repoRoot, file.path);
    if (!contents) {
      files.push({ path: file.path, oldPath: file.oldPath, status: file.status, kind: file.kind, omitted: "not-a-file" });
      continue;
    }

    if (contents.byteLength > maxFileBytes) {
      files.push({ path: file.path, oldPath: file.oldPath, status: file.status, kind: file.kind, omitted: "larger-than-max-file-bytes" });
      continue;
    }

    const relativeSnapshot = snapshotPathFor(file.path);
    const target = path.join(outputDir, relativeSnapshot);
    await mkdir(path.dirname(target), { recursive: true });
    const text = contents.toString("utf8");
    const redacted = redactContent(text);
    for (const finding of redacted.findings) {
      redactions.push({ path: file.path, rule: finding.rule, severity: "warn", message: finding.message });
    }
    await writeFile(target, redacted.findings.length > 0 ? redacted.content : contents);
    const manifestSnapshot = path.sep === "\\" ? relativeSnapshot.replace(/\\/g, "/") : relativeSnapshot;
    files.push({ path: file.path, oldPath: file.oldPath, status: file.status, kind: file.kind, snapshot: manifestSnapshot });
  }

  return files;
}

async function readWorkingTreeFile(repoRoot: string, filePath: string): Promise<Buffer | undefined> {
  const source = resolveInside(repoRoot, filePath);
  try {
    const sourceStat = await stat(source);
    return sourceStat.isFile() ? readFile(source) : undefined;
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
}

function isMissingFileError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

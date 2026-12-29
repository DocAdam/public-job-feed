const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { mergeBatches } = require("./merge-batches");
const { exportPublicSlices } = require("./export-public-slices");

const generatedAt = "2026-12-01T10:00:00.000Z";

async function fixture(t, writer, ext = "csv") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "feed-alias-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const publicRoot = path.join(root, "public");
  const merge = writer === "merge";
  const directory = merge ? path.join(root, "merged") : path.join(publicRoot, "slices");
  await fs.mkdir(publicRoot);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(publicRoot, "public-job-feed-latest.json"), "[]\n");
  await fs.writeFile(path.join(publicRoot, "public-job-feed-latest.csv"), "Title\n");
  const prefix = "public-job-feed-" + (merge ? "merged" : "firehose");
  const link = path.join(directory, prefix + "." + ext);
  await fs.writeFile(path.join(directory, "previous." + ext), "previous\n");
  await fs.symlink("previous." + ext, link);
  if (merge) {
    const batch = path.join(root, "batch");
    const titlesPath = path.join(root, "titles.md");
    const batchIndexPath = path.join(root, "batch-index.json");
    const ATS = "greenhouse";
    await fs.mkdir(batch);
    await fs.writeFile(titlesPath, "# IC Roles\n- Technical Writer\n");
    await fs.writeFile(batchIndexPath, JSON.stringify([{ ATS, BatchName: "batch", IndexStatus: "OK", PublicFeedRows: 0 }]));
    await fs.writeFile(path.join(batch, "jobs-batch-summary.json"), JSON.stringify({ ATS, JobsFetched: 0 }));
    await fs.writeFile(path.join(batch, "jobs-batch-fetch-log.json"), JSON.stringify([
      { ATS, CatalogSlug: "fixture", FetchedAt: generatedAt, Status: "empty" },
    ]));
    await fs.writeFile(path.join(batch, "public-job-feed-batch.json"), "[]\n");
    const write = () => mergeBatches({ ats: "all", generatedAt, batchIndexPath, batchesRoot: root, outputDir: directory,
      titlesPath, includeReview: true, skipJson: false, skipCsv: false, publicRoot, curated: async () => ({ rows: [] }) });
    return { link, write, target: path.join(publicRoot, "public-job-feed-latest." + ext) };
  }
  const write = () => exportPublicSlices(publicRoot, { profile: "full", writeFullSlices: true }, generatedAt, 0);
  return { link, write, target: path.join(publicRoot, "public-job-feed-latest." + ext) };
}

for (const writer of ["export", "merge"]) {
  for (const ext of ["csv", "json"]) {
    test(writer + " keeps the " + ext + " alias if creating the replacement fails", async t => {
      const { link, write, target } = await fixture(t, writer, ext);
      const fault = Object.assign(new Error("injected link failure"), { code: "EIO" });
      const symlink = fs.symlink;
      t.mock.method(fs, "symlink", async (relative, dest) => {
        if (path.resolve(path.dirname(dest), relative) === target) throw fault;
        return symlink(relative, dest);
      });
      await assert.rejects(write(), error => error === fault);
      assert.equal(await fs.readFile(link, "utf8"), "previous\n");
      assert.equal(await fs.readlink(link), "previous." + ext);
    });

    test(writer + " preserves the " + ext + " alias if the final rename fails", async t => {
      const { link, write, target } = await fixture(t, writer, ext);
      const fault = Object.assign(new Error("injected rename failure"), { code: "EIO" });
      const rename = fs.rename;
      let pending;
      t.mock.method(fs, "rename", async (source, dest) => {
        if (dest !== link) return rename(source, dest);
        pending = source;
        assert.notEqual(source, link);
        assert.equal(path.dirname(source), path.dirname(link));
        assert.equal(await fs.readlink(source), path.relative(path.dirname(link), target));
        assert.equal(await fs.readFile(link, "utf8"), "previous\n");
        throw fault;
      });
      await assert.rejects(write(), error => error === fault);
      assert.equal(await fs.readFile(link, "utf8"), "previous\n");
      assert.equal(await fs.readlink(link), "previous." + ext);
      assert.equal(await fs.readFile(path.join(path.dirname(link), "previous." + ext), "utf8"), "previous\n");
      await assert.rejects(fs.lstat(pending), { code: "ENOENT" });
    });
  }
}

for (const writer of ["export", "merge"]) {
  test(writer + " installs relative links on replacement and first use", async t => {
    const { link, write, target } = await fixture(t, writer);
    await write();
    for (const ext of ["csv", "json"]) {
      const alias = link.replace(/csv$/, ext);
      const destination = target.replace(/csv$/, ext);
      assert.equal(await fs.readlink(alias), path.relative(path.dirname(alias), destination));
      assert.deepEqual(await fs.readFile(alias), await fs.readFile(destination));
    }
    assert.equal(await fs.readFile(path.join(path.dirname(link), "previous.csv"), "utf8"), "previous\n");
  });

  test(writer + " leaves an occupied temporary path alone", async t => {
    const { link, write } = await fixture(t, writer);
    const symlink = fs.symlink;
    let occupied;
    t.mock.method(fs, "symlink", async (relative, dest) => {
      occupied = dest;
      await fs.writeFile(dest, "other", { flag: "wx" });
      return symlink(relative, dest);
    });
    await assert.rejects(write(), { code: "EEXIST" });
    assert.equal(await fs.readFile(occupied, "utf8"), "other");
    assert.equal(await fs.readFile(link, "utf8"), "previous\n");
  });

  test(writer + " refuses a directory in place of the alias", async t => {
    const { link, write } = await fixture(t, writer);
    await fs.unlink(link);
    await fs.mkdir(link);
    const saved = path.join(link, "saved");
    await fs.writeFile(saved, "unchanged");
    await assert.rejects(write(), error => ["ENOTDIR", "EISDIR", "ENOTEMPTY", "EPERM"].includes(error.code));
    assert.equal(await fs.readFile(saved, "utf8"), "unchanged");
    const entries = await fs.readdir(path.dirname(link));
    assert.deepEqual(entries.filter(name => name.endsWith(".tmp")), []);
  });
}

test("cleanup preserves an unrelated file substituted at the temporary path", async t => {
  const { link, write } = await fixture(t, "export");
  const failure = new Error("rename failed");
  const rename = fs.rename;
  let substituted;
  t.mock.method(fs, "rename", async (source, dest) => {
    if (dest !== link) return rename(source, dest);
    substituted = source;
    await fs.unlink(source);
    await fs.writeFile(source, "other", { flag: "wx" });
    throw failure;
  });
  const error = await write().catch(err => err);
  assert.equal(await fs.readFile(link, "utf8"), "previous\n");
  assert.equal(await fs.readFile(substituted, "utf8"), "other");
  assert.equal(error.cause, failure);
  assert.equal(error.errors[1].code, "EINVAL");
});

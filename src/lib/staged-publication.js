const fs = require("node:fs/promises");
const path = require("node:path");
const nodeFs = require("node:fs");
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { safeDirectory } = require("./batch-maintenance");

// Call under the refresh lock and history write guard. Only remove saved
// directories after every replacement succeeds. Preserve the stage on error.
async function promoteStaged(root, stage, names, { files = false, exclusive = [], deferred } = {}) {
  const project = require("./files").fromRoot();
  const marked = [".cooperative-refresh-pilot.json", ".cooperative-board-pilot.json"].some(name => {
    try { nodeFs.lstatSync(path.join(project, "data/jobs", name)); return true; }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  });
  if (deferred) return promoteDeferred(root, stage, names, { files, exclusive, deferred });
  if (marked) {
    const jobs = path.join(project, "data/jobs"), releaseStage = path.resolve(stage);
    const safeRelease = files && path.resolve(root) === jobs && path.dirname(releaseStage) === jobs &&
      path.basename(releaseStage).startsWith(".release-") && Array.isArray(names) && names.every(name =>
        typeof name === "string" && name === path.normalize(name) && !path.isAbsolute(name) &&
        ["public", "index", "merged", "reports", "state"].includes(name.split(path.sep)[0]) &&
        !name.split(path.sep).includes(".."));
    if (!safeRelease) throw new Error("Marked fixture requires deferred promotion");
  }
  const recovery = path.join(stage, "previous");
  await fs.mkdir(recovery);
  const moved = [];
  const installed = [];
  try {
    for (const name of names) {
      const target = path.join(root, name);
      if (files) {
        await safeDirectory(path.dirname(target), true);
        await safeDirectory(path.dirname(path.join(recovery, name)), true);
      }
      const prior = await fs.lstat(target).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (prior) {
        if (exclusive.includes(name)) throw new Error("Archive already exists: " + target);
        if (files) {
          const next = await fs.lstat(path.join(stage, name));
          if (!(prior.isFile() || (prior.isSymbolicLink() && next.isSymbolicLink()))) throw new Error("Unsafe release target: " + target);
        } else if (!prior.isDirectory()) throw new Error(`Invalid package directory: ${target}`);
        await fs.rename(target, path.join(recovery, name));
        moved.push(name);
      }
      await fs.rename(path.join(stage, name), target);
      installed.push(name);
    }
  } catch (error) {
    const failures = [];
    for (const name of installed.reverse()) {
      try { await fs.rename(path.join(root, name), path.join(stage, name)); }
      catch (rollbackError) { failures.push(`withdraw ${path.join(root, name)}: ${rollbackError.message}`); }
    }
    for (const name of moved.reverse()) {
      try { await fs.rename(path.join(recovery, name), path.join(root, name)); }
      catch (rollbackError) { failures.push(`restore ${path.join(recovery, name)}: ${rollbackError.message}`); }
    }
    const rollback = failures.length ? `Recovery incomplete: ${failures.join(". ")}` : "Prior package restored or untouched.";
    throw new Error(`Package promotion failed: ${error.message}. ${rollback} Candidate and recovery path: ${stage}`, { cause: error });
  }
  await fs.rm(stage, { recursive: true }).catch((error) => {
    console.warn(`Package promotion succeeded. Review remaining files in ${stage}: ${error.message}`);
  });
}

// The deferred API is deliberately limited to the live refresh fixture owner.
// Its in-memory handle cannot be reconstructed from a durable receipt.
const transactions = new WeakMap();
const sha256 = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const same = (a, b) => isDeepStrictEqual(a, b);
function syncDirectory(dir) {
  const fd = nodeFs.openSync(dir, "r");
  try { nodeFs.fsyncSync(fd); } finally { nodeFs.closeSync(fd); }
}
function durable(file, value) {
  const bytes = JSON.stringify(value) + "\n";
  const fd = nodeFs.openSync(file, "wx", 0o600);
  try { nodeFs.writeFileSync(fd, bytes); nodeFs.fsyncSync(fd); } finally { nodeFs.closeSync(fd); }
  syncDirectory(path.dirname(file));
  return sha256(bytes);
}
function directory(file) {
  const st = nodeFs.lstatSync(file);
  if (!st.isDirectory() || st.isSymbolicLink() || nodeFs.realpathSync(file) !== file) throw new Error("Unsafe directory: " + file);
  return { device: st.dev, inode: st.ino, mode: st.mode & 0o7777 };
}
function identity(file) {
  const st = nodeFs.lstatSync(file);
  return { device: st.dev, inode: st.ino, mode: st.mode & 0o7777 };
}
function tree(root, fixture) {
  const out = {};
  function visit(file, rel) {
    const st = nodeFs.lstatSync(file), entry = identity(file);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      entry.type = "directory"; out[rel] = entry;
      for (const name of nodeFs.readdirSync(file).sort()) visit(path.join(file, name), rel ? rel + "/" + name : name);
    } else if (st.isFile() && !st.isSymbolicLink()) {
      entry.type = "file"; entry.sha256 = sha256(nodeFs.readFileSync(file)); out[rel] = entry;
    } else if (st.isSymbolicLink()) {
      entry.type = "symlink"; entry.target = nodeFs.readlinkSync(file);
      const expectedTarget = path.join(fixture, "data/jobs/public/public-job-feed-latest.csv");
      if (path.basename(file) !== "06_full_firehose.csv" || path.basename(path.dirname(file)) !== "latest" || entry.target !== expectedTarget) throw new Error("Unexpected package link: " + file);
      const target = nodeFs.realpathSync(file);
      if (target !== expectedTarget) throw new Error("Linked content escapes or differs from fixture source: " + file);
      const ts = nodeFs.lstatSync(target);
      if (!ts.isFile() || ts.isSymbolicLink()) throw new Error("Invalid linked content: " + file);
      entry.resolvedTarget = target; entry.targetIdentity = identity(target);
      entry.targetSHA256 = sha256(nodeFs.readFileSync(target)); out[rel] = entry;
    } else throw new Error("Unsupported package entry: " + file);
  }
  visit(root, ""); return out;
}
function absent(file) {
  try { nodeFs.lstatSync(file); return false; } catch (error) { if (error.code === "ENOENT") return true; throw error; }
}
function owner(tx) {
  const board = require("./board-cooperative-pilot");
  board.assertRefreshOwnerWrite();
  if (!same(directory(tx.root), tx.rootIdentity) || !same(directory(tx.stage), tx.stageIdentity) ||
      !same(directory(tx.evidenceDir), tx.evidenceIdentity)) throw new Error("Transaction directory identity changed");
  const claimPath = path.join(tx.fixture, "operation.lock"), lockPath = path.join(tx.fixture, "data/jobs/state/feed-refresh.lock");
  for (const [file, snapshot] of [[claimPath, tx.claim], [lockPath, tx.lock]]) {
    const st = nodeFs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink() || !same(identity(file), snapshot.identity) || sha256(nodeFs.readFileSync(file)) !== snapshot.sha256) throw new Error("Operation claim or feed lock changed");
  }
  const lock = JSON.parse(nodeFs.readFileSync(lockPath, "utf8"));
  if (lock.pid !== process.pid || lock.token !== tx.feedToken) throw new Error("Feed lock does not belong to this owner");
}
function readHandle(handle, state = "installed") {
  const tx = transactions.get(handle);
  if (!tx || tx.state !== state) throw new Error("Live transaction authorization required");
  owner(tx); return tx;
}
function checkPlan(tx) {
  const st = nodeFs.lstatSync(tx.planPath);
  if (!st.isFile() || st.isSymbolicLink() || !same(identity(tx.planPath), tx.planIdentity) || sha256(nodeFs.readFileSync(tx.planPath)) !== tx.planHash) throw new Error("Transaction intent changed");
}
function checkInstalled(tx) {
  for (const item of tx.items) {
    if (!same(tree(item.target, tx.fixture), item.candidate)) throw new Error("Installed package changed: " + item.target);
    if (!absent(item.staged)) throw new Error("Staged package path is occupied: " + item.staged);
  }
  if (!same(tree(tx.recovery, tx.fixture), tx.recoveryTree)) throw new Error("Recovery directory changed");
}
async function promoteDeferred(root, stage, names, { files, exclusive, deferred }) {
  if (files || exclusive.length || !deferred || typeof deferred.feedToken !== "string") throw new Error("Unsupported deferred transaction options");
  const fixture = require("./files").fromRoot();
  const foundation = require("../../prototypes/cooperative-operation-ownership/coordinator");
  if (foundation.fixtureRoot(fixture) !== fixture) throw new Error("Fixture root differs");
  require("./board-cooperative-pilot").assertRefreshOwnerWrite();
  const marker = path.join(fixture, "data/jobs/.cooperative-refresh-pilot.json"), ms = nodeFs.lstatSync(marker);
  if (!ms.isFile() || ms.isSymbolicLink() || JSON.parse(nodeFs.readFileSync(marker)).version !== 1) throw new Error("Invalid refresh fixture marker");
  root = path.resolve(root); stage = path.resolve(stage);
  if (root !== path.join(fixture, "data/jobs/gsheet-package") || path.dirname(stage) !== root || !path.basename(stage).startsWith(".candidate-") || !Array.isArray(names) || names.length !== 2 || !/^\d{8}-\d{4}$/.test(names[0]) || names[1] !== "latest") throw new Error("Unsupported fixture package paths or names");
  const rootIdentity = directory(root), stageIdentity = directory(stage), recovery = path.join(stage, "previous");
  if (!absent(recovery)) throw new Error("Existing recovery path requires review");
  const claimPath = path.join(fixture, "operation.lock"), claimBytes = nodeFs.readFileSync(claimPath), claim = JSON.parse(claimBytes);
  if (claim.operation !== "refresh" || claim.pid !== process.pid || !/^[a-f0-9-]{36}$/.test(claim.runId)) throw new Error("Invalid refresh operation");
  const evidenceDir = path.join(fixture, "operation-" + claim.runId), evidenceIdentity = directory(evidenceDir);
  const lockPath = path.join(fixture, "data/jobs/state/feed-refresh.lock"), lockBytes = nodeFs.readFileSync(lockPath);
  const tx = { fixture, root, stage, recovery, rootIdentity, stageIdentity, evidenceDir, evidenceIdentity, feedToken: deferred.feedToken,
    claim: { identity: identity(claimPath), sha256: sha256(claimBytes) }, lock: { identity: identity(lockPath), sha256: sha256(lockBytes) },
    operation: claim.runId, transaction: crypto.randomUUID(), state: "planning" };
  owner(tx);
  tx.items = names.map(name => {
    const staged = path.join(stage, name), target = path.join(root, name), saved = path.join(recovery, name);
    directory(staged);
    const candidate = tree(staged, fixture);
    let prior = null;
    if (!absent(target)) { directory(target); prior = tree(target, fixture); }
    return { name, staged, target, saved, candidate, prior };
  });
  tx.planPath = path.join(evidenceDir, "promotion-intent-" + tx.transaction + ".json");
  const plan = { version: 1, operation: tx.operation, transaction: tx.transaction, root, stage, recovery, rootIdentity, stageIdentity, claim: tx.claim, lock: tx.lock, items: tx.items };
  owner(tx); tx.planHash = durable(tx.planPath, plan); tx.planIdentity = identity(tx.planPath);
  const moved = [], installed = [];
  try {
    owner(tx); checkPlan(tx);
    if (!absent(recovery)) throw new Error("Existing recovery path requires review");
    await fs.mkdir(recovery);
    for (const item of tx.items) {
      owner(tx); checkPlan(tx);
      if (!same(tree(item.staged, fixture), item.candidate)) throw new Error("Candidate changed");
      if (item.prior) {
        if (!same(tree(item.target, fixture), item.prior)) throw new Error("Prior package changed");
        await fs.rename(item.target, item.saved); moved.push(item);
      } else if (!absent(item.target)) throw new Error("Destination became occupied");
      owner(tx); checkPlan(tx);
      await fs.rename(item.staged, item.target); installed.push(item);
    }
    tx.recoveryTree = tree(recovery, fixture);
    if (!same(nodeFs.readdirSync(recovery).sort(), tx.items.filter(item => item.prior).map(item => item.name).sort())) throw new Error("Unexpected recovery entry");
    for (const item of tx.items) if (item.prior && !same(tree(item.saved, fixture), item.prior)) throw new Error("Saved prior package differs");
    tx.items.forEach(item => { if (!same(tree(item.target, fixture), item.candidate)) throw new Error("Installed package differs"); });
    owner(tx); checkPlan(tx);
    const receipt = { version: 1, operation: tx.operation, transaction: tx.transaction, planSHA256: tx.planHash,
      installed: tx.items.map(item => ({ name: item.name, destination: item.target, inventory: item.candidate })), recovery, recoveryInventory: tx.recoveryTree };
    tx.receiptPath = path.join(evidenceDir, "promotion-installed-" + tx.transaction + ".json");
    tx.receiptHash = durable(tx.receiptPath, receipt); tx.receiptIdentity = identity(tx.receiptPath);
    tx.state = "installed";
    const handle = Object.freeze({ operation: tx.operation, transaction: tx.transaction, planPath: tx.planPath, planSHA256: tx.planHash,
      receiptPath: tx.receiptPath, receiptSHA256: tx.receiptHash, recovery });
    transactions.set(handle, tx); return handle;
  } catch (error) {
    const failures = [];
    for (const item of installed.reverse()) try {
      owner(tx);
      if (!absent(item.staged) || !same(tree(item.target, fixture), item.candidate)) throw new Error("Installed or staged path changed");
      await fs.rename(item.target, item.staged);
    } catch (e) { failures.push("withdraw " + item.target + ": " + e.message); }
    for (const item of moved.reverse()) try {
      owner(tx);
      if (!absent(item.target) || !same(tree(item.saved, fixture), item.prior)) throw new Error("Saved or target path changed");
      await fs.rename(item.saved, item.target);
    } catch (e) { failures.push("restore " + item.saved + ": " + e.message); }
    throw new Error(`Package promotion failed: ${error.message}. ${failures.length ? "Recovery incomplete: " + failures.join(". ") : "Prior package restored or untouched."} Candidate and recovery path: ${stage}`, { cause: error });
  }
}
async function rollbackDeferred(handle) {
  const tx = readHandle(handle); checkPlan(tx); checkInstalled(tx); tx.state = "rolling-back";
  durable(path.join(tx.evidenceDir, "promotion-rollback-intent-" + tx.transaction + ".json"), { operation: tx.operation, transaction: tx.transaction, planSHA256: tx.planHash });
  try {
    for (const item of [...tx.items].reverse()) { owner(tx); await fs.rename(item.target, item.staged); }
    for (const item of [...tx.items].reverse()) if (item.prior) { owner(tx); await fs.rename(item.saved, item.target); }
    owner(tx);
    const file = path.join(tx.evidenceDir, "promotion-rolled-back-" + tx.transaction + ".json");
    const hash = durable(file, { operation: tx.operation, transaction: tx.transaction, planSHA256: tx.planHash });
    tx.state = "rolled-back"; return { path: file, sha256: hash };
  } catch (error) { tx.state = "recovery-required"; throw new Error("Deferred rollback incomplete; preserve transaction evidence: " + error.message, { cause: error }); }
}
async function finalizeDeferred(handle, verificationPath, { beforeRemove } = {}) {
  const tx = readHandle(handle); checkPlan(tx);
  const expectedPath = path.join(tx.evidenceDir, "promotion-verified-" + tx.transaction + ".json");
  if (verificationPath !== expectedPath) throw new Error("Matching owner verification evidence required");
  const st = nodeFs.lstatSync(verificationPath);
  if (!st.isFile() || st.isSymbolicLink()) throw new Error("Unsafe owner verification evidence");
  const bytes = nodeFs.readFileSync(verificationPath), verification = JSON.parse(bytes);
  const receiptStat = nodeFs.lstatSync(tx.receiptPath);
  if (!receiptStat.isFile() || receiptStat.isSymbolicLink() || !same(identity(tx.receiptPath), tx.receiptIdentity) || sha256(nodeFs.readFileSync(tx.receiptPath)) !== tx.receiptHash ||
      verification.kind !== "fixture-owner-installed-verification" || verification.outcome !== "verified" || verification.ownerPid !== process.pid || verification.operation !== tx.operation || verification.transaction !== tx.transaction || verification.planSHA256 !== tx.planHash || verification.receiptSHA256 !== tx.receiptHash ||
      !same(verification.installed, JSON.parse(nodeFs.readFileSync(tx.receiptPath)).installed)) throw new Error("Owner verification evidence does not match transaction");
  checkInstalled(tx); owner(tx); checkPlan(tx);
  const verificationIdentity = identity(verificationPath), verificationHash = sha256(bytes);
  tx.state = "finalizing";
  try {
    durable(path.join(tx.evidenceDir, "promotion-finalization-intent-" + tx.transaction + ".json"), { operation: tx.operation, transaction: tx.transaction, planSHA256: tx.planHash, verificationSHA256: verificationHash, recovery: tx.recovery });
    // The refresh owner can recheck its writer ledger and original proof after
    // durable intent. The transaction checks below still guard the removal.
    if (beforeRemove) await beforeRemove();
    owner(tx); checkPlan(tx); checkInstalled(tx);
    if (!same(identity(verificationPath), verificationIdentity) || sha256(nodeFs.readFileSync(verificationPath)) !== verificationHash) throw new Error("Owner verification changed");
    await fs.rm(tx.recovery, { recursive: true });
    syncDirectory(tx.stage);
    owner(tx);
    if (!absent(tx.recovery)) throw new Error("Recovery path still exists");
    const file = path.join(tx.evidenceDir, "promotion-finalized-" + tx.transaction + ".json");
    const hash = durable(file, { operation: tx.operation, transaction: tx.transaction, planSHA256: tx.planHash, verificationSHA256: verificationHash, removed: [tx.recovery] });
    tx.state = "finalized"; return { path: file, sha256: hash, removed: [tx.recovery] };
  } catch (error) {
    tx.state = "recovery-required";
    let remaining;
    try { remaining = absent(tx.recovery) ? null : tree(tx.recovery, tx.fixture); } catch (e) { remaining = { error: e.message }; }
    try { owner(tx); durable(path.join(tx.evidenceDir, "promotion-finalization-failed-" + tx.transaction + ".json"), { operation: tx.operation, transaction: tx.transaction, error: error.message, remaining }); }
    catch (recordError) { error.evidenceError = recordError.message; }
    const failure = new Error("Deferred finalization failed; recovery required: " + error.message, { cause: error });
    failure.remaining = remaining; failure.evidenceError = error.evidenceError; throw failure;
  }
}
module.exports = { promoteStaged, rollbackDeferred, finalizeDeferred };

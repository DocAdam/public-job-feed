const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

async function replaceWithRelativeSymlink(linkPath, targetPath) {
  const directory = path.dirname(linkPath);
  const pending = path.join(directory, `.${path.basename(linkPath)}.${randomUUID()}.tmp`);
  const relative = path.relative(directory, targetPath);
  // Create exclusively. If this fails, the temporary name is not ours to remove.
  await fs.symlink(relative, pending);
  try {
    await fs.rename(pending, linkPath);
  } catch (error) {
    try {
      if (await fs.readlink(pending) !== relative) {
        throw new Error("Temporary alias target changed during replacement");
      }
      await fs.unlink(pending);
    } catch (cleanup) {
      if (cleanup.code !== "ENOENT") {
        throw new AggregateError([error, cleanup], "Alias replacement and cleanup failed", { cause: error });
      }
    }
    throw error;
  }
}

module.exports = { replaceWithRelativeSymlink };

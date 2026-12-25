const perf = require("./run-performance");
const nodeFs = require("fs");
const fs = require("fs/promises");
const path = require("path");

const projectRoot = path.resolve(__dirname, "../..");

function fromRoot(...parts) {
  return path.join(projectRoot, ...parts);
}

function getTestReportsDir() {
  const index = process.argv.indexOf("--report-dir", 2);
  if (index < 0) return fromRoot("data", "jobs", "reports");
  const directory = process.argv[index + 1];
  if (!directory || directory.startsWith("--")) throw new Error("--report-dir requires a directory");
  return path.resolve(directory);
}

async function ensureDir(dirPath) {
  await fs.mkdir(dirPath, { recursive: true });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetriableFsError(error) {
  return ["EBUSY", "EAGAIN", "ETIMEDOUT"].includes(error && error.code);
}

async function withFsRetry(action, label) {
  const maxAttempts = 4;
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      lastError = error;
      if (!isRetriableFsError(error) || attempt === maxAttempts) {
        throw error;
      }

      const delayMs = 500 * attempt;
      console.warn(`Retrying ${label} after ${error.code} (${attempt}/${maxAttempts})...`);
      await sleep(delayMs);
    }
  }

  throw lastError;
}

async function readJsonFile(filePath) {
  const text = await withFsRetry(() => fs.readFile(filePath, "utf8"), `read ${filePath}`);
  return JSON.parse(text);
}

async function readCanonicalFeedSummary(filePath) {
  const summary = await readJsonFile(path.join(path.dirname(filePath), "public-job-feed-latest-summary.json"));
  if (!Number.isSafeInteger(summary?.TotalRows) || summary.TotalRows < 0) {
    throw new Error("Invalid canonical feed row count");
  }
  return summary;
}

async function readLargeJsonArrayFile(filePath, options) {
  const rows = [];
  for await (const row of iterateLargeJsonArrayFile(filePath, options)) rows.push(row);
  return rows;
}

async function* iterateLargeJsonArrayFile(filePath, options) {
  for await (const { row } of iterateStrictLineJsonArrayFile(filePath, options)) yield row;
}

// Scan only the outer array and object boundaries. JSON.parse owns the object
// grammar. Keep one unfinished object even when the whole array is on one line.
async function* iterateStrictLineJsonArrayFile(filePath, { expectedRows, digest } = {}) {
  if (expectedRows === undefined && path.resolve(filePath) === fromRoot("data/jobs/public/public-job-feed-latest.json")) {
    expectedRows = (await readCanonicalFeedSummary(filePath)).TotalRows;
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let state = "opening";
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let lineNumber = 1;
  let objectLine = 0;
  let count = 0;
  let parts = [];

  const stream = nodeFs.createReadStream(filePath);
  const endRead = perf.canonicalRead(filePath, stream, "parse");
  let status = "partial";
  try {
    for await (const bytes of stream) {
      digest?.update(bytes);
      const chunk = decoder.decode(bytes, { stream: true });
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];
        if (ch === "\n") lineNumber++;
        if (depth) {
          if (quoted) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') quoted = false;
          } else if (ch === '"') quoted = true;
          else if (ch === "{") depth++;
          else if (ch === "}" && --depth === 0) {
            const tail = chunk.slice(start, i + 1);
            let row;
            try {
              row = JSON.parse(parts.length ? parts.join("") + tail : tail);
            } catch (error) {
              throw new Error(`Invalid JSON object starting on line ${objectLine}: ${error.message}`);
            }
            parts = [];
            state = "separator";
            count++;
            yield { lineNumber: objectLine, row };
          }
          continue;
        }
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") continue;
        if (state === "opening" && ch === "[") state = "first";
        else if ((state === "first" || state === "separator") && ch === "]") state = "closed";
        else if (state === "separator" && ch === ",") state = "object";
        else if ((state === "first" || state === "object") && ch === "{") {
          start = i;
          objectLine = lineNumber;
          depth = 1;
        } else {
          throw new Error(`Invalid JSON array framing on line ${lineNumber} (${state})`);
        }
      }
      if (depth) parts.push(chunk.slice(start));
    }
    decoder.decode(); // Reject a partial UTF-8 character at EOF.
    if (state !== "closed" || depth) throw new Error(`Incomplete JSON array on line ${lineNumber}`);
    if (expectedRows !== undefined && count !== expectedRows) {
      throw new Error(`Feed row count differs: expected ${expectedRows}, read ${count}`);
    }
    status = "complete";
  } catch (error) {
    status = "failed";
    throw error;
  } finally {
    endRead?.(status, count);
  }
}

async function getAvailableBytes(filePath) {
  const stats = await fs.statfs(filePath);
  return Number(stats.bavail) * Number(stats.bsize);
}

async function writeJsonFile(filePath, data) {
  await ensureDir(path.dirname(filePath));

  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`
  );

  try {
    await withFsRetry(
      () => fs.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8"),
      `write ${tempPath}`
    );
    await withFsRetry(() => fs.rename(tempPath, filePath), `rename ${tempPath}`);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

async function writeTextFile(filePath, text) {
  await ensureDir(path.dirname(filePath));

  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`
  );

  try {
    await withFsRetry(() => fs.writeFile(tempPath, text, "utf8"), `write ${tempPath}`);
    await withFsRetry(() => fs.rename(tempPath, filePath), `rename ${tempPath}`);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

async function writeJsonObjectFile(filePath, object) {
  await writeJsonFile(filePath, object);
}

function stringifyJsonLine(value) {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function writeStreamChunk(stream, chunk, digest) {
  digest?.update(chunk);
  return new Promise((resolve, reject) => {
    function onError(error) {
      reject(error);
    }

    stream.once("error", onError);
    stream.write(chunk, "utf8", (error) => {
      stream.off("error", onError);
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function writeLargeJsonArrayFile(filePath, rows, mapRow = (row) => row, digest) {
  await ensureDir(path.dirname(filePath));

  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`
  );
  const stream = nodeFs.createWriteStream(tempPath, { encoding: "utf8" });
  const endWrite = /^public-job-feed-latest\.(csv|json)$/.test(path.basename(filePath))
    ? perf.begin("canonical.serialize", { File: filePath, RecordsConsumed: rows.length }) : null;

  try {
    await writeStreamChunk(stream, "[\n", digest);

    for (let index = 0; index < rows.length; index += 1) {
      if (index > 0) {
        await writeStreamChunk(stream, ",\n", digest);
      }

      await writeStreamChunk(stream, stringifyJsonLine(mapRow(rows[index])), digest);
    }

    await writeStreamChunk(stream, "\n]\n", digest);

    await new Promise((resolve, reject) => {
      stream.end(resolve);
      stream.once("error", reject);
    });
    await fs.rename(tempPath, filePath);
    endWrite?.("complete", () => ({ BytesSerialized: stream.bytesWritten, RecordsEmitted: rows.length, TemporaryFilesRenamed: 1 }));
  } catch (error) {
    endWrite?.("failed", () => ({ BytesWrittenBeforeFailure: stream.bytesWritten }));
    stream.destroy();
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

module.exports = {
  ensureDir,
  fromRoot,
  getAvailableBytes,
  getTestReportsDir,
  iterateLargeJsonArrayFile,
  iterateStrictLineJsonArrayFile,
  readCanonicalFeedSummary,
  readJsonFile,
  readLargeJsonArrayFile,
  stringifyJsonLine,
  writeJsonObjectFile,
  writeJsonFile,
  writeTextFile,
  writeLargeJsonArrayFile,
};

#!/usr/bin/env node
'use strict';
const { resolve } = require('node:path');
const { readEvidence, saveReport } = require('../lib/daily/exception-report');

async function main(args) {
  if (args.length < 3 || args.length > 4) {
    throw Error(
      'Usage: node src/scripts/report-gdj-exceptions.js RECEIPT.json RECEIPT_SHA256 PRIVATE_DIRECTORY [TRACKER.csv]',
    );
  }
  const [receipt, sha256, dir, tracker] = args;
  const started = performance.now();
  const data = await readEvidence({ reference: resolve(receipt), sha256 });
  const read = performance.now();
  const result = saveReport(data, resolve(dir), tracker && resolve(tracker));
  console.log(
    JSON.stringify(
      {
        ...result,
        readMs: Math.round(read - started),
        reportMs: Math.round(performance.now() - read),
        peakRssKiB: process.resourceUsage().maxRSS,
      },
      null,
      2,
    ),
  );
}

if (require.main === module)
  main(process.argv.slice(2)).catch((error) => {
    console.error('Report only failed. Preserve the publication. Retry only this report.', error.message);
    process.exitCode = 1;
  });

const assert = require("assert");
const fs = require("fs/promises");
const { fromRoot } = require("../lib/files");

async function main() {
  const plistPath = fromRoot("launchers", "com.public-job-feed.maintain-index.plist.example");
  const installerPath = fromRoot("launchers", "Install Passive Job Index Refresh.command");
  const [plist, installer] = await Promise.all([fs.readFile(plistPath, "utf8"), fs.readFile(installerPath, "utf8")]);
  const projectDir = installer.match(/^PROJECT_DIR="(\/[^"\r\n]+)"$/m)?.[1];
  assert.ok(projectDir, "installer PROJECT_DIR must be an absolute path");
  const plistString = (key) => plist.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`))?.[1];

  assert.equal(plistString("Label"), "com.public-job-feed.maintain-index");
  assert.equal(plistString("WorkingDirectory"), projectDir, "plist and installer must point to the same project");
  assert.equal(plistString("StandardOutPath"), `${projectDir}/data/jobs/logs/passive-maintenance.log`);
  assert.equal(plistString("StandardErrorPath"), `${projectDir}/data/jobs/logs/passive-maintenance-error.log`);
  assert.match(plist, /<string>\/bin\/zsh<\/string>/);
  assert.match(plist, /<string>-lc<\/string>/);
  assert.match(plist, /\/opt\/homebrew\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin/);
  assert.match(plist, /npm run jobs:maintain-index/);
  assert.doesNotMatch(plist, /<key>KeepAlive<\/key>/, "one scheduled process must not be configured as KeepAlive");
  assert.match(installer, /^LABEL="com\.public-job-feed\.maintain-index"$/m);
  assert.match(installer, /^SOURCE="\$PROJECT_DIR\/launchers\/\$LABEL\.plist\.example"$/m);
  assert.match(installer, /^TARGET="\$HOME\/Library\/LaunchAgents\/\$LABEL\.plist"$/m);
  assert.match(installer, /^cp "\$SOURCE" "\$TARGET"$/m);
  assert.match(installer, /^launchctl bootstrap "\$DOMAIN" "\$TARGET"$/m);
  console.log("Passive LaunchAgent smoke test passed.");
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { main };

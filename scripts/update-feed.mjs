import { runUpdateFeed } from "./update-feed.js";

const dryRun = process.argv.includes("--dry-run");
runUpdateFeed({ dryRun })
  .then(({ result }) => {
    console.log(JSON.stringify(result, null, 2));
  })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });

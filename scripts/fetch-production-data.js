import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveKeys, bucket, seedLocalR2 } from "./local-r2.js";

const isNewsDocument = (value) => !Array.isArray(value) && Array.isArray(value?.news);

const findProductionData = async (temporaryFile) => {
  for (const key of archiveKeys) {
    const child = Bun.spawn(
      [process.execPath, "x", "cf", "r2", "objects", "get", key, "--bucket-name", bucket],
      { stdin: "ignore", stdout: Bun.file(temporaryFile), stderr: "ignore" },
    );
    if ((await child.exited) !== 0) continue;

    try {
      const value = JSON.parse(await readFile(temporaryFile, "utf8"));
      if (isNewsDocument(value)) return key;
    } catch {
      // Try the next key when the object cannot be fetched, parsed, or recognized as a news document.
    }
  }
  return null;
};

const main = async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "kf3-notification-search-"));
  const temporaryFile = join(temporaryDirectory, "production-data.json");
  try {
    const sourceKey = await findProductionData(temporaryFile);
    if (sourceKey === null) {
      console.warn("本番R2の初期データを取得できないため、ダミーデータを使用します");
      return;
    }

    await seedLocalR2(temporaryFile);
    console.log(`本番R2の${sourceKey}をローカルR2へ投入しました`);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

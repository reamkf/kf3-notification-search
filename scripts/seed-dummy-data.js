import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedLocalR2 } from "./local-r2.js";

const dummyDocument = {
  news: [
    {
      id: 1,
      targetUrl: "/info/detail/development.html",
      title: "開発用のお知らせ",
      newsDate: "2026年01月01日 00時00分00秒",
      updated: "",
    },
  ],
};
const main = async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "kf3-notification-search-"));
  const temporaryFile = join(temporaryDirectory, "initial-data.json");
  try {
    await writeFile(temporaryFile, JSON.stringify(dummyDocument), "utf8");
    await seedLocalR2(temporaryFile);
    console.log("ローカルR2へダミーデータを投入しました");
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

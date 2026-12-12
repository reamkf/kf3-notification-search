export const bucket = "kf3-notif-data";
export const archiveKeys = ["archive/current.json", "entries_merged_20241107.json"];

export async function seedLocalR2(file) {
  const persistTo = process.env.CF_PERSIST_TO;
  for (const key of archiveKeys) {
    const child = Bun.spawn(
      [
        process.execPath,
        "x",
        "cf",
        "r2",
        "objects",
        "put",
        key,
        "--bucket-name",
        bucket,
        "--local",
        ...(persistTo ? ["--persist-to", persistTo] : []),
        "--file",
        file,
        "--content-type",
        "application/json",
      ],
      { stdout: "ignore", stderr: "inherit" },
    );
    if ((await child.exited) !== 0) throw new Error(`ローカルR2への投入に失敗しました: ${key}`);
  }
}

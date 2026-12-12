import { bindings, defineConfig, exports, triggers } from "cf/config";

const queue = "kf3-notif-archive-update";

export default defineConfig(({ mode }) => {
  const test = mode === "test";
  const name = test ? "kf3notif-test" : "kf3notif";
  const prefix = test ? "test-" : "";
  const dev = { remote: mode === "restore" };
  const storage = {
    KF3_NOTIF_CACHE: bindings.kv({
      id: test ? "test-kf3-notif-cache" : "07df384a6c6e40039d42e663e6a13b7a",
      dev,
    }),
    KF3_NOTIF_DATA: bindings.r2({ name: `${prefix}kf3-notif-data`, dev }),
    KF3_NOTIF_BACKUP: bindings.r2({ name: `${prefix}kf3-notif-backup`, dev }),
  };

  if (mode === "restore") {
    return {
      worker: {
        name: "kf3notif-restore-operator",
        entrypoint: "./scripts/restore-worker.ts",
        compatibilityDate: "2024-04-01",
        compatibilityFlags: ["nodejs_compat"],
        workersDev: false,
        env: storage,
      },
    };
  }

  return {
    worker: {
      name,
      entrypoint: mode === "development" ? "./app/dev-server.ts" : "./app/worker.ts",
      compatibilityDate: test ? "2024-04-01" : "2024-09-23",
      compatibilityFlags: test ? ["nodejs_compat", "rpc"] : ["nodejs_compat"],
      placement: { mode: "smart" },
      observability: {
        enabled: true,
        logs: { enabled: true, headSamplingRate: 1 },
        traces: { enabled: true, headSamplingRate: 1 },
      },
      triggers: [
        triggers.scheduled({ schedule: "15 18 * * *" }),
        triggers.queue({
          name: queue,
          maxBatchSize: 1,
          maxBatchTimeout: 1,
          maxConcurrency: 1,
          maxRetries: 3,
        }),
      ],
      env: {
        ...storage,
        KF3_ARCHIVE_UPDATE_QUEUE: bindings.queue({ name: queue }),
        KF3_REFRESH_COORDINATOR: bindings.durableObject({
          worker: name,
          exportName: "NewsRefreshCoordinator",
        }),
        CF_VERSION_METADATA: bindings.versionMetadata(),
        ASSETS: bindings.assets(),
      },
      exports: {
        NewsRefreshCoordinator: exports.durableObject({ storage: "sqlite" }),
      },
    },
  };
});

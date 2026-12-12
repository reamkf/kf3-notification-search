import { cloudflare } from "@cloudflare/vite-plugin";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import tailwindcss from "@tailwindcss/vite";
import ssg from "@hono/vite-ssg";
import honox from "honox/vite";
import { defineConfig, lazyPlugins } from "vite-plus";

const cloudflareDevOptimizeDeps = {
  name: "kf3notif-cloudflare-vite-optimize",
  config: () => ({
    environments: {
      kf3notif: {
        optimizeDeps: {
          include: [
            "@cloudflare/workers-types",
            "dayjs",
            "dayjs/locale/ja",
            "dayjs/plugin/timezone",
            "dayjs/plugin/utc",
            "hono",
            "hono/jsx",
            "hono/jsx-renderer",
            "hono/jsx/jsx-dev-runtime",
            "honox/factory",
            "honox/server",
            "honox/vite/components",
            "valibot",
          ],
        },
      },
    },
  }),
};

const tooling = {
  lint: {
    plugins: ["typescript", "unicorn", "oxc"],
    categories: {
      correctness: "error",
    },
    env: {
      builtin: true,
    },
  },
  fmt: {
    ignorePatterns: [],
  },
  staged: {
    "*.{js,jsx,ts,tsx,mts,cts}": "vp check --fix",
    "*.{json,jsonc}": "vp check --fix",
  },
};

export default defineConfig(({ command, mode }) => {
  if (mode === "test") {
    return {
      ...tooling,
      test: {
        reporters: ["verbose"],
        projects: [
          {
            test: {
              name: "unit",
              include: ["**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"],
              exclude: ["**/*.worker.test.ts", "**/e2e/**", "**/node_modules/**", "**/dist/**"],
              environment: "node",
            },
          },
          {
            plugins: [cloudflareTest({ config: true, remoteBindings: false })],
            test: {
              name: "worker",
              include: ["app/**/*.worker.test.ts"],
            },
          },
        ],
      },
    };
  }

  if (mode === "restore") {
    if (command !== "serve") throw new Error("The restore Worker is local-only");
    return {
      ...tooling,
      publicDir: false,
      server: { host: "127.0.0.1", port: 8790, strictPort: true },
      plugins: cloudflare(),
    };
  }

  if (command === "serve" && mode === "development") {
    return {
      ...tooling,
      server: {
        host: true,
        allowedHosts: true,
      },
      plugins: lazyPlugins(() => [
        tailwindcss(),
        ...cloudflare({ viteEnvironment: { name: "kf3notif" } }),
        cloudflareDevOptimizeDeps,
        honox({
          entry: "./app/dev-server.ts",
          client: {
            input: ["/app/client.ts", "/app/style.css", "/app/font.css"],
          },
          devServer: {
            exclude: [/^\/.*/],
            handleHotUpdate({ server, file }) {
              const normalizedFile = file.replaceAll("\\\\", "/");
              if (!normalizedFile.includes("/app/") || normalizedFile.endsWith(".css")) return;
              server.hot.send({ type: "full-reload" });
              return [];
            },
          },
        }),
      ]),
      ssr: {
        external: ["dayjs", "cloudflare:workers"],
      },
    };
  }

  if (mode === "ssg") {
    return {
      ...tooling,
      build: {
        emptyOutDir: false,
      },
      plugins: lazyPlugins(() => [tailwindcss(), honox(), ssg({ entry: "./app/ssg.ts" })]),
      ssr: {
        external: ["dayjs"],
      },
    };
  }

  if (mode !== "client") {
    return { ...tooling, publicDir: "dist", plugins: cloudflare() };
  }

  return {
    ...tooling,
    plugins: lazyPlugins(() => [
      tailwindcss(),
      honox({
        entry: "./app/worker.ts",
        client: {
          input: ["/app/client.ts", "/app/style.css", "/app/font.css"],
        },
      }),
    ]),
    ssr: {
      external: ["dayjs", "cloudflare:workers"],
    },
  };
});

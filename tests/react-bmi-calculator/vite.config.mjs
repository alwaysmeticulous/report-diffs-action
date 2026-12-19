import { defineConfig } from "vite";

export default defineConfig({
  // React 16.11 has no automatic JSX runtime, so use the classic transform
  // (React.createElement), the same mode create-react-app used for it.
  oxc: {
    jsx: { runtime: "classic" },
  },
  build: {
    // The CI workflows, the upload-assets step and the Dockerfile read from build/.
    outDir: "build",
  },
  server: {
    port: 3000,
  },
  preview: {
    port: 3000,
  },
});

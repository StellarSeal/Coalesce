import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  // src-tauri/target is cargo build output inside the watched root - watching it
  // races cargo writes (EBUSY crashes) and slows HMR scanning ~100k artifacts.
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/target/**", "**/src-tauri/gen/**"] },
  },
});

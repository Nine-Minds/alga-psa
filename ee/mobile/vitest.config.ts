import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default defineConfig({
  esbuild: {
    jsx: "automatic",
  },
  resolve: {
    alias: {
      "react-native": path.resolve(__dirname, "test/mocks/react-native.ts"),
      "react-native-safe-area-context": path.resolve(__dirname, "test/mocks/react-native-safe-area-context.ts"),
      "react-native-webview": path.resolve(__dirname, "test/mocks/react-native-webview.ts"),
      expo: path.resolve(__dirname, "test/mocks/expo.ts"),
      "expo-modules-core": path.resolve(__dirname, "test/mocks/expo-modules-core.ts"),
      "expo-file-system": path.resolve(__dirname, "test/mocks/expo-file-system.ts"),
      "expo-localization": path.resolve(__dirname, "test/mocks/expo-localization.ts"),
      "rn-emoji-keyboard": path.resolve(__dirname, "test/mocks/rn-emoji-keyboard.ts"),
      "@expo/vector-icons": path.resolve(__dirname, "test/mocks/expo-vector-icons.ts"),
      "@sentry/react-native": path.resolve(__dirname, "test/mocks/sentry-react-native.ts"),
      "expo-constants": path.resolve(__dirname, "test/mocks/expo-constants.ts"),
      "expo-notifications": path.resolve(__dirname, "test/mocks/expo-notifications.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    setupFiles: ["./vitest.setup.ts"],
    pool: "forks",
  },
});

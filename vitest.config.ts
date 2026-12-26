import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    env: {
      DATABASE_URL: "postgres://postgres:postgres@localhost:5432/realtor_test",
      APP_BASE_URL: "https://agent.test",
      ADMIN_USER: "test",
      ADMIN_PASSWORD: "test",
      APPROVAL_TOKEN_SECRET: "test-secret-test-secret",
      REALTOR_NAME: "Ray",
      TZ: "America/Toronto",
      HIGHLEVEL_API_TOKEN: "", // never pick up a real token from the shell
      HIGHLEVEL_LOCATION_ID: "",
      ALLOWED_TELEGRAM_USER_IDS: "111",
      SHOWING_BOT_TOKEN: "test:token", // tests register fake channels; the real Telegram API is never called
    },
  },
});

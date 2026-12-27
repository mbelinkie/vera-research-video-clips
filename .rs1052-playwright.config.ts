import config from "./playwright.auth.config.ts";
export default {
  ...config,
  use: {
    ...config.use,
    launchOptions: {
      executablePath: "/opt/pw-browsers/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell",
    },
  },
};

// Keep CI below Linux's ephemeral port range after the browser-auth suite.
export const webPort = process.env.CI ? "23112" : "43112";
export const webOrigin = `http://127.0.0.1:${webPort}`;

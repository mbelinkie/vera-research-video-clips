/** Stream a validated private media target without exposing native credentials. */
export async function serveDesktopLocalMedia(
  request: Request,
  path: string,
  options: {
    port: number | undefined;
    getAccessToken: () => Promise<string | undefined>;
    origin: string;
    sessionSecret: string;
    nativeActionSecret: string;
    fetch?: typeof fetch;
  },
) {
  if (!options.port) return new Response(null, { status: 503 });
  try {
    const accessToken = await options.getAccessToken();
    if (!accessToken) return new Response(null, { status: 401 });
    const range = request.headers.get("range");
    const response = await (options.fetch ?? fetch)(
      `http://127.0.0.1:${options.port}${path}`,
      {
        headers: {
          authorization: `Bearer ${accessToken}`,
          origin: options.origin,
          "x-research-video-session": options.sessionSecret,
          "x-research-video-native-action": options.nativeActionSecret,
          ...(range && { range }),
        },
        redirect: "error",
        signal: request.signal,
      },
    );
    return new Response(response.body, {
      status: response.status,
      headers: response.headers,
    });
  } catch {
    return new Response(null, { status: 503 });
  }
}

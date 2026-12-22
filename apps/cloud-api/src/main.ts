import { loadConfig } from "@research-video/config";
import { startStandaloneCloudApi } from "./runtime.ts";

await startStandaloneCloudApi(loadConfig());

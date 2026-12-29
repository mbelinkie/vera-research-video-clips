import {
  connection,
  showRegistrationLink,
  verifiedConnection,
  gateway,
  rememberedProject,
} from "./connect.js";
if (new URLSearchParams(location.search).has("connected")) {
  try {
    const paired = await verifiedConnection(await connection());
    const projects = await gateway(paired.origin, "projects", {}, paired.key);
    const projectId =
      (await rememberedProject(paired, projects)) ||
      (projects.length === 1 ? projects[0].id : "");
    const url = new URL("/", paired.origin);
    if (projectId) url.searchParams.set("projectId", projectId);
    document.querySelector("#open-vera").href = url.href;
    document.querySelector("#open-vera").hidden = false;
    document.querySelector("#ready").hidden = false;
    document.querySelector("#welcome").hidden = true;
  } catch {
    // If disconnected, the ordinary welcome remains available.
  }
}

if (!document.querySelector("#welcome").hidden) {
  const saved = await connection().catch(() => undefined);
  void showRegistrationLink(
    document.querySelector("#ask-account"),
    saved?.origin,
  );
}

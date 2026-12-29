import { useMemo } from "react";
import {
  BatchTranscriptionProviderPanel,
  createLanguageServiceClient,
  useProjectLanguageServices,
} from "./language-service-panels.tsx";
import type { ResearchRequest } from "./research-library-data.ts";
import type { BulkIntakePolicy } from "./source-bulk-intake-panel.tsx";

/**
 * The paid and free choices the website offers for one project. Nothing is read
 * until `active`, and a choice lives only as long as this project and session.
 */
export function useWebsitePaidChoices(
  request: ResearchRequest,
  projectId: string,
  active: boolean,
): BulkIntakePolicy | undefined {
  const client = useMemo(() => createLanguageServiceClient(request), [request]);
  const scope = useMemo(() => ({}), [request, projectId]);
  const choices = useProjectLanguageServices(
    client,
    active ? projectId : undefined,
    scope,
    0,
    true,
  );
  if (!active) return undefined;
  const {
    transcriptionExecutionPolicy,
    transcriptionConsent,
    translationConsent,
  } = choices;
  return {
    transcriptionExecutionPolicy,
    ...(transcriptionConsent ? { transcriptionConsent } : {}),
    ...(translationConsent ? { translationConsent } : {}),
    providerSelector: (
      <BatchTranscriptionProviderPanel
        choices={choices}
        freeNote="Local Whisper and Local Argos are free. They run on a computer that processes this project’s sources, not in this browser."
      />
    ),
  };
}

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from "react";
import { VeraLoading } from "./vera-logo.tsx";

/** Browsers can remember a failed module fetch for the life of the document. */
export function retryScreenChunk<Module>(
  path: string,
  importer: string,
  attempt: number,
): Promise<Module> {
  const url = new URL(path, importer);
  url.searchParams.set("screen-retry", String(attempt));
  return import(/* @vite-ignore */ url.href);
}

function LoadingDialog({
  children,
  onClose,
}: {
  children: ReactNode;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label="Add a source"
      style={{ background: "transparent", border: 0, color: "inherit" }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}

/** Share the loaded component across opens and handle module failures in place. */
export function deferredScreen<Props extends object>(
  load: (attempt: number) => Promise<ComponentType<Props>>,
  name: string,
) {
  let pending: ReturnType<typeof load> | undefined;
  let loaded: ComponentType<Props> | undefined;
  let attempt = 0;

  return function DeferredScreen({
    onLoadCancel,
    recoveryFocus,
    ...props
  }: Props & {
    onLoadCancel?(): void;
    recoveryFocus?: RefObject<HTMLElement | null>;
  }) {
    const [Screen, setScreen] = useState(() => loaded);
    const [failed, setFailed] = useState(false);
    const [retries, setRetries] = useState(0);
    const retry = useRef<HTMLButtonElement>(null);
    const modal = Boolean(onLoadCancel);
    useLayoutEffect(() => {
      if (modal && failed) retry.current?.focus();
      if (Screen && retries > 0 && document.activeElement === document.body)
        recoveryFocus?.current?.focus();
    }, [modal, failed, Screen, retries, recoveryFocus]);

    useEffect(() => {
      if (loaded) {
        setScreen(() => loaded);
        return;
      }
      let current = true;
      pending ??= load(attempt++).then(
        (component) => (loaded = component),
        (error: unknown) => {
          pending = undefined;
          throw error;
        },
      );
      void pending.then(
        (component) => {
          if (current) setScreen(() => component);
        },
        () => {
          if (current) setFailed(true);
        },
      );
      return () => {
        current = false;
      };
    }, [retries]);

    if (Screen) return <Screen {...(props as Props)} />;
    const status = failed ? (
      <div className="research-detail">
        <p role="alert" className="form-message error">
          Couldn’t open {name}.{" "}
          <button
            ref={retry}
            type="button"
            onClick={() => {
              setFailed(false);
              setRetries((value) => value + 1);
            }}
          >
            Try again
          </button>
          {onLoadCancel && (
            <button type="button" onClick={onLoadCancel}>
              Close
            </button>
          )}
        </p>
      </div>
    ) : (
      <VeraLoading>Loading {name}…</VeraLoading>
    );
    return onLoadCancel ? (
      <LoadingDialog onClose={onLoadCancel}>{status}</LoadingDialog>
    ) : (
      status
    );
  };
}

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
} from "react";
import { VeraLoading } from "./vera-logo.tsx";

type LoadActions = {
  onLoadRetry(): void;
  onLoadCancel?(): void;
};

/** Share the loaded component across opens and handle module failures in place. */
export function deferredScreen<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  name: string,
) {
  let pending: ReturnType<typeof load> | undefined;
  let loaded: ComponentType<Props> | undefined;

  return function DeferredScreen({
    onLoadRetry,
    onLoadCancel,
    ...props
  }: Props & LoadActions) {
    const [Screen, setScreen] = useState(() => loaded);
    const [failed, setFailed] = useState(false);
    const retry = useRef<HTMLButtonElement>(null);
    const dialog = Boolean(onLoadCancel);
    useLayoutEffect(() => {
      if (dialog && failed) retry.current?.focus();
    }, [dialog, failed]);

    useEffect(() => {
      if (loaded) {
        setScreen(() => loaded);
        return;
      }
      let current = true;
      pending ??= load().then((module) => (loaded = module));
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
    }, []);

    if (Screen) return <Screen {...(props as Props)} />;
    if (!failed) return <VeraLoading>Loading {name}…</VeraLoading>;
    return (
      <div className="research-detail">
        <p role="alert" className="form-message error">
          Couldn’t open {name}.{" "}
          <button ref={retry} type="button" onClick={onLoadRetry}>
            Try again
          </button>
          {onLoadCancel && (
            <button type="button" onClick={onLoadCancel}>
              Close
            </button>
          )}
        </p>
      </div>
    );
  };
}

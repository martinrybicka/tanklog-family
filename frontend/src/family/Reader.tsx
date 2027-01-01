import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";

type Status = {
  state: "active" | "local" | "error" | "broken";
  checked_at: string | null;
};
export const readerKey = ["ocr-status"];

function useReader() {
  return useQuery({
    queryKey: readerKey,
    queryFn: async () => (await api<Status>("ocr/status/")).data,
    refetchInterval: 60000,
    staleTime: 30000,
    retry: false,
  });
}

export function ReaderStatus() {
  const { data, isError } = useReader();
  const state = isError ? "unknown" : data?.state;
  const label =
    state === "active"
      ? "AI připojena"
      : state === "local"
        ? "Lokální OCR"
        : state === "error" || state === "broken"
          ? "AI nedostupná"
          : "Stav OCR neznámý";
  return (
    <small
      className="reader-status"
      data-state={state}
      role="status"
      title={
        data?.checked_at
          ? "Poslední ověření " +
            new Date(data.checked_at).toLocaleString("cs-CZ")
          : label
      }
    >
      <i aria-hidden />
      {label}
    </small>
  );
}

export function ReaderNotice() {
  const { data, isError } = useReader();
  return (
    <small className="reader-privacy">
      {isError || !data
        ? "Při aktivní AI se snímek odešle OpenAI."
        : data.state === "local" || data.state === "broken"
          ? "Čtení probíhá na serveru TankLog."
          : "Snímek přečte AI od OpenAI. Při výpadku ho automaticky přečte TankLog."}
    </small>
  );
}

export function sourceLabel(engine?: string | null) {
  return !engine
    ? ""
    : engine === "Codex"
      ? "Přečetla AI. "
      : "Přečteno lokálně. ";
}

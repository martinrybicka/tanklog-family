import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  ExternalLink,
  LoaderCircle,
  RefreshCw,
  Unplug,
} from "lucide-react";
import { api, errorText } from "../lib/api";
import { ErrorMessage } from "../components/ui";
import { readerKey } from "./Reader";

type Action = "login" | "enable" | "refresh" | "disconnect";
const messages = {
  local: "Účtenky i tachometr teď čte lokální OCR.",
  pending: "Čekáme na potvrzení v ChatGPT.",
  failed: "Přihlášení se nezdařilo. Zkuste připojení znovu.",
  expired: "Platnost kódu vypršela. Vyžádejte si nový.",
  ready: "Účet je připojený. Vyberte model a ověřte jeho čtení.",
  active: "AI je aktivní pro celou rodinu.",
  error: "Poslední pokus o spojení selhal. Při dalším čtení se AI zkusí znovu.",
  broken: "Uložené připojení nelze načíst. Odpojte ho a přihlaste se znovu.",
};
const levels: Record<string, string> = {
  "": "Výchozí podle modelu",
  none: "Bez přemýšlení",
  minimal: "Minimální",
  low: "Nízká",
  medium: "Střední",
  high: "Vysoká",
  xhigh: "Velmi vysoká",
  max: "Maximální",
  ultra: "Ultra",
  persistent: "Vytrvalá",
};
const label = (value: string) => levels[value] ?? value;
type Configuration = {
  efforts?: Record<string, string[]>;
  effort?: string;
  state: keyof typeof messages;
  models: string[] | null;
  model: string | null;
  checked_at: string | null;
};
const endpoint = "admin/integrations/codex/";

export function AiSettings() {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ["codex-settings"],
    queryFn: () => api<Configuration>(endpoint),
    refetchInterval: (q) =>
      q.state.data?.data.state === "pending" ? 2200 : false,
  });
  const [chosen, select] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<{
    code: string;
    etag: string | null;
  } | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState("");
  const current = query.data?.data;
  const models = current?.models ?? [];
  const model =
    [chosen, current?.model, "gpt-6.3-astra", "gpt-6.1-terra"].find(
      (m) => m && models.includes(m),
    ) ??
    models[0] ??
    "";
  const available = current?.efforts?.[model] ?? [];
  const saved = current?.effort ?? "";
  const selected = picked ?? (model === current?.model ? saved : "");
  const effort = available.includes(selected) ? selected : "";
  async function run(action: Action) {
    if (busy || !query.data) return;
    setBusy(action);
    setError("");
    setChallenge(null);
    try {
      const response = await api<Configuration & { user_code?: string }>(
        endpoint,
        {
          method: "POST",
          body: action === "enable" ? { action, model, effort } : { action },
          etag: query.data.etag ?? undefined,
        },
      );
      if (response.data.user_code)
        setChallenge({ code: response.data.user_code, etag: response.etag });
      if (action === "disconnect") select("");
      if (action !== "refresh") setPicked(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      await Promise.all([
        query.refetch(),
        client.invalidateQueries({ queryKey: readerKey }),
      ]);
      setBusy(null);
    }
  }
  const pending = current?.state === "pending";
  const connected = !!current?.models || current?.state === "broken";
  return (
    <section className="family-card family-admin-settings ai-settings">
      <h2>
        <Bot size={21} /> Čtení fotografií přes AI
      </h2>
      <p className="family-note">
        Po zapnutí se fotografie účtenek a tachometru odešlou ke čtení OpenAI
        přes připojený účet Codex. Čerpají jeho limit. Při výpadku automaticky
        pomůže lokální OCR.
      </p>
      <ErrorMessage>
        {error || (query.error && errorText(query.error))}
      </ErrorMessage>
      {current && (
        <>
          <p className="ai-summary" role="status">
            {messages[current.state]}{" "}
            {current.model && (
              <strong>
                {current.model} · {label(saved)}
              </strong>
            )}
            {current.checked_at && (
              <small>
                Poslední ověření{" "}
                {new Date(current.checked_at).toLocaleString("cs-CZ")}
              </small>
            )}
          </p>
          {!connected && !pending && (
            <>
              <p className="family-note">
                V nastavení zabezpečení ChatGPT povolte přihlášení Codexu pomocí
                kódu zařízení.
              </p>
              <button
                className="family-primary"
                disabled={!!busy}
                onClick={() => run("login")}
              >
                Připojit Codex přes kód
              </button>
            </>
          )}
          {pending &&
            (challenge && challenge.etag === query.data?.etag ? (
              <div className="ai-code">
                <p>
                  Na stránce OpenAI zadejte tento jednorázový kód. Nikomu ho
                  neposílejte.
                </p>
                <code>{challenge.code}</code>
                <a
                  className="family-primary"
                  target="_blank"
                  rel="noopener noreferrer"
                  href="https://auth.openai.com/codex/device"
                >
                  Otevřít přihlášení <ExternalLink size={16} />
                </a>
              </div>
            ) : (
              <p>
                Kód je vidět pouze v okně, kde jste připojení zahájili. Pro nový
                kód nejprve zrušte přihlášení.
              </p>
            ))}
          {current.models && (
            <>
              <label className="family-field">
                Model pro čtení fotografií
                <select
                  disabled={!!busy}
                  value={model}
                  onChange={(e) => {
                    select(e.target.value);
                    setPicked(null);
                  }}
                >
                  {models.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
              <label className="family-field">
                Přemýšlivost
                <select
                  disabled={!!busy || !available.length}
                  value={effort}
                  onChange={(e) => setPicked(e.target.value)}
                >
                  <option value="">{label("")}</option>
                  {available.map((level) => (
                    <option key={level} value={level}>
                      {label(level)}
                    </option>
                  ))}
                </select>
              </label>
              <p className="family-note">
                {available.length
                  ? "Vyšší úroveň může čtení zpomalit a zvýšit spotřebu limitu. Po 22 sekundách nastoupí lokální OCR."
                  : "Pro načtení dostupných úrovní zvolte Obnovit modely."}{" "}
                Výběr se pro účtenky i tachometr uloží po úspěšném přečtení
                zkušebního obrázku.
              </p>
              <div className="ai-actions">
                <button
                  className="family-primary"
                  disabled={!!busy || !model}
                  onClick={() => run("enable")}
                >
                  {!current.model
                    ? "Otestovat a zapnout AI"
                    : current.model === model && saved === effort
                      ? "Otestovat připojení AI"
                      : "Otestovat a uložit změny"}
                </button>
                <button
                  className="family-secondary"
                  disabled={!!busy}
                  onClick={() => run("refresh")}
                >
                  <RefreshCw size={15} /> Obnovit modely
                </button>
              </div>
            </>
          )}
          {(pending || connected) && (
            <button
              className="family-text-button"
              disabled={!!busy}
              onClick={() => run("disconnect")}
            >
              <Unplug size={16} />
              {pending ? "Zrušit přihlášení" : "Odpojit Codex"}
            </button>
          )}
        </>
      )}
      {busy && (
        <p role="status">
          <LoaderCircle className="spin" size={16} />{" "}
          {busy === "enable" ? "Ověřuji čtení obrázku…" : "Pracuji…"}
        </p>
      )}
    </section>
  );
}

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Camera, Images, LoaderCircle } from "lucide-react";
import { api, errorText } from "../lib/api";
import { ReaderNotice, readerKey, sourceLabel } from "./Reader";

type Reading = { odometer_km: string | null; engine: string };
export function OdometerPhoto({
  vehicle,
  value,
  change,
  busy,
  reading,
  onReading,
}: {
  vehicle: string;
  value: string;
  change: (value: string) => void;
  busy: boolean;
  reading: boolean;
  onReading: (busy: boolean) => void;
}) {
  const client = useQueryClient();
  const [message, setMessage] = useState("");
  const [suggested, setSuggested] = useState("");
  async function scan(file?: File) {
    if (!file || busy) return;
    setSuggested("");
    if (file.size > 10 * 1024 ** 2) {
      setMessage("Fotografie smí mít nejvýše 10 MiB.");
      return;
    }
    setMessage("");
    onReading(true);
    try {
      const body = new FormData();
      body.set("vehicle_id", vehicle);
      body.set("file", file);
      const { data } = await api<Reading>("family/odometer/", {
        method: "POST",
        body,
      });
      const km = data.odometer_km;
      const source = sourceLabel(data.engine);
      if (km == null) {
        setMessage(
          source +
            "Celkový nájezd není jasný. Vyfoťte zblízka údaj ODO nebo ho doplňte ručně.",
        );
        return;
      }
      if (value && km !== value) {
        setSuggested(km);
        setMessage(
          source + "Hodnota se liší od zadané. Původní stav jsme ponechali.",
        );
      } else {
        change(km);
        setMessage(source + "Zkontrolujte celkový stav podle displeje.");
      }
    } catch (e) {
      setMessage(errorText(e) + " Stav můžete zadat ručně.");
    } finally {
      onReading(false);
      void client.invalidateQueries({ queryKey: readerKey });
    }
  }
  return (
    <div className="meter-photo">
      <div className="meter-actions">
        {["Vyfotit tachometr", "Z galerie"].map((label, i) => (
          <label className="family-file-library" key={label}>
            {i === 0 ? <Camera size={17} /> : <Images size={17} />} {label}
            <input
              type="file"
              aria-label={
                i === 0 ? label : "Vybrat fotografii tachometru z galerie"
              }
              accept="image/jpeg,image/png"
              capture={i === 0 ? "environment" : undefined}
              disabled={busy || !vehicle}
              onChange={(e) => {
                void scan(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </label>
        ))}
      </div>
      <small>
        Vyfoťte celkový stav v km (ODO). TankLog uloží jen potvrzené číslo.{" "}
      </small>
      <ReaderNotice />
      <p role="status">
        {reading ? (
          <>
            <LoaderCircle size={14} className="spin" /> Čtu tachometr…
          </>
        ) : (
          message
        )}
      </p>
      {suggested && suggested !== value && (
        <button
          type="button"
          className="family-secondary"
          disabled={busy}
          onClick={() => {
            change(suggested);
            setSuggested("");
            setMessage("Stav je doplněný. Zkontrolujte ho podle displeje.");
          }}
        >
          Použít {Number(suggested).toLocaleString("cs-CZ")} km
        </button>
      )}
    </div>
  );
}

import { ChevronDown } from "lucide-react";
import { StationPicker } from "./StationPicker";
import { fuels, today } from "./api";

export type Form = {
  date: string;
  liters: string;
  total_amount: string;
  odometer_km: string;
  station_code: string;
  station_custom_name: string;
  fuel_type: string;
  note: string;
  is_full_tank: boolean;
};
export const emptyForm = (): Form => ({
  date: today(),
  liters: "",
  total_amount: "",
  odometer_km: "",
  station_code: "",
  station_custom_name: "",
  fuel_type: "",
  note: "",
  is_full_tank: false,
});
export function ReceiptFields({
  form,
  busy,
  showExtra,
  change,
  editing = false,
  meter,
}: {
  form: Form;
  busy: boolean;
  showExtra: boolean;
  editing?: boolean;
  meter?: React.ReactNode;
  change: <K extends keyof Form>(key: K, value: Form[K]) => void;
}) {
  return (
    <>
      <label className="family-field">
        Datum tankování
        <input
          required
          type="date"
          max={today()}
          value={form.date}
          disabled={busy}
          onChange={(e) => change("date", e.target.value)}
        />
      </label>
      <div className="family-form-pair">
        <label className="family-field">
          Natankováno (l)
          <input
            required
            inputMode="decimal"
            placeholder="např. 42,5"
            value={form.liters}
            disabled={busy}
            onChange={(e) => change("liters", e.target.value)}
          />
        </label>
        <label className="family-field">
          Zaplaceno (Kč)
          <input
            required
            inputMode="decimal"
            placeholder="např. 1 650"
            value={form.total_amount}
            disabled={busy}
            onChange={(e) =>
              change("total_amount", e.target.value.replace(/\s/g, ""))
            }
          />
        </label>
      </div>
      <label className="family-field">
        Tachometr (km)
        <input
          inputMode="numeric"
          placeholder="Nepovinné, pomůže se spotřebou"
          value={form.odometer_km}
          disabled={busy}
          onChange={(e) =>
            change("odometer_km", e.target.value.replace(/\s/g, ""))
          }
        />
      </label>
      {meter}
      <label className="family-checkbox">
        <input
          type="checkbox"
          checked={form.is_full_tank}
          disabled={busy}
          onChange={(e) => change("is_full_tank", e.target.checked)}
        />
        <span>
          Natankováno do plné
          <small>
            Pro měření spotřeby vyplňte i tachometr. Označte jen skutečně plnou
            nádrž.
          </small>
        </span>
      </label>
      <details className="family-extra" open={!!showExtra}>
        <summary>
          Palivo, stanice a poznámka
          <ChevronDown size={15} />
        </summary>
        <label className="family-field">
          Druh paliva
          <select
            value={form.fuel_type}
            disabled={busy}
            onChange={(e) => change("fuel_type", e.target.value)}
          >
            {!editing && <option value="">Podle nastavení auta</option>}
            {Object.entries(fuels).map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="family-field">
          Čerpací stanice
          <select
            value={form.station_code}
            disabled={busy}
            onChange={(e) => {
              change("station_code", e.target.value);
              change("station_custom_name", "");
            }}
          >
            {[
              "",
              "ORLEN",
              "SHELL",
              "MOL",
              "OMV",
              "EUROOIL",
              "TANK_ONO",
              "OTHER",
            ].map((code) => (
              <option value={code} key={code}>
                {code === "OTHER"
                  ? "Jiná stanice"
                  : code.replace("_", " ") || "Nevybráno"}
              </option>
            ))}
          </select>
        </label>
        {form.station_code === "OTHER" && (
          <label className="family-field">
            Název čerpací stanice
            <input
              required
              maxLength={120}
              value={form.station_custom_name}
              disabled={busy}
              onChange={(e) => change("station_custom_name", e.target.value)}
            />
          </label>
        )}
        <StationPicker
          busy={busy}
          choose={(label) => {
            change("station_code", "OTHER");
            change("station_custom_name", label);
          }}
        />
        <label className="family-field">
          Poznámka
          <textarea
            aria-label="Poznámka"
            maxLength={2000}
            disabled={busy}
            value={form.note}
            onChange={(e) => change("note", e.target.value)}
          />
        </label>
      </details>
    </>
  );
}

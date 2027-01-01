import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, RotateCcw } from "lucide-react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { ErrorMessage, Loading } from "../components/ui";
import { api, ApiError, errorText } from "../lib/api";
import type { Refueling } from "../lib/types";
import { ReceiptFields, type Form } from "./ReceiptFields";
import { ReaderNotice, sourceLabel, readerKey } from "./Reader";
import { fuelLabel, type Draft } from "./api";

export function FamilyEdit() {
  const { id } = useParams();
  const record = useQuery({
    queryKey: ["refuelings", id],
    queryFn: () => api<Refueling>(`refuelings/${id}/`),
    refetchOnWindowFocus: false,
  });
  if (record.isPending) return <Loading />;
  if (record.error)
    return (
      <>
        <Link to="/historie">Zpět na historii</Link>
        <ErrorMessage>{errorText(record.error)}</ErrorMessage>
      </>
    );
  if (!record.data.data.permissions.edit)
    return <Navigate to={`/historie/${id}`} replace />;
  return <Editor key={id} initial={record.data} />;
}

function fields(item: Refueling): Form {
  return {
    date: item.date,
    liters: item.liters,
    total_amount: item.total_amount,
    odometer_km: item.odometer_km?.toString() ?? "",
    is_full_tank: item.is_full_tank,
    fuel_type: item.fuel_type,
    station_code: item.station_code,
    station_custom_name: item.station_custom_name,
    note: item.note,
  };
}

type Extraction = {
  engine?: string;
  id: string;
  stale: boolean;
  suggestions: Draft["suggestions"];
};
function Editor({
  initial,
}: {
  initial: { data: Refueling; etag: string | null };
}) {
  // Svážeme formulář s původní verzí i při obnovení dat na pozadí.
  const [{ data: item, etag }] = useState(initial);
  const [form, setForm] = useState(() => fields(item));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [warnings, setWarnings] = useState<ApiError["warnings"]>([]);
  const [scan, setScan] = useState<Extraction | null>(null);
  const [applied, setApplied] = useState("");
  const navigate = useNavigate();
  const client = useQueryClient();
  const detail = `/historie/${item.id}`;
  const path = `refuelings/${item.id}/`;
  function change<K extends keyof Form>(key: K, value: Form[K]) {
    setForm((current) => ({ ...current, [key]: value }));
    setWarnings([]);
    setError("");
  }
  async function save(confirm = false) {
    setError("");
    setBusy(true);
    const original = fields(item);
    const body: Record<string, unknown> = Object.fromEntries(
      Object.entries(form).filter(
        ([key, val]) => original[key as keyof Form] !== val,
      ),
    );
    for (const key of ["liters", "total_amount"])
      if (key in body) body[key] = String(body[key]).replace(",", ".");
    if (body.odometer_km === "") body.odometer_km = null;
    if (confirm) body.confirmed_warning_codes = warnings.map((w) => w.code);
    if (applied) body.extraction_id = applied;
    try {
      if (Object.keys(body).length) {
        const result = await api<Refueling>(path, {
          method: "PATCH",
          etag: etag ?? undefined,
          body,
        });
        client.setQueryData(["refuelings", item.id], result);
        await Promise.all(
          ["refueling", "refuelings", "vehicles", "analytics"].map((key) =>
            client.invalidateQueries({ queryKey: [key] }),
          ),
        );
      }
      navigate(detail, { replace: true });
    } catch (e) {
      setError(errorText(e));
      if (e instanceof ApiError) {
        setWarnings(e.warnings);
        setConflict(e.status === 412);
      }
    } finally {
      setBusy(false);
    }
  }
  async function read() {
    setBusy(true);
    setError("");
    setScan(null);
    try {
      const { data } = await api<Extraction>(path + "recognize/", {
        method: "POST",
        body: {},
        etag: etag ?? undefined,
      });
      if (data.stale)
        throw new Error("Účtenka se změnila. Otevřete tankování znovu.");
      setScan(data);
    } catch (e) {
      setError(errorText(e));
    } finally {
      void client.invalidateQueries({ queryKey: readerKey });
      setBusy(false);
    }
  }
  const suggestions = scan?.suggestions;
  const options = (
    [
      "date",
      "liters",
      "total_amount",
      "fuel_type",
      "station_code",
      "odometer_km",
    ] as const
  ).filter((key) => suggestions?.[key]);
  return (
    <div className="family-wizard">
      <Link className="family-back" to={detail}>
        <ArrowLeft size={17} /> Zpět na tankování
      </Link>
      <div className="family-review-heading">
        <h1>Opravit tankování</h1>
        <p>{item.vehicle_name}</p>
      </div>
      <div
        className={`family-review-grid ${item.receipt ? "" : "without-photo"}`}
      >
        {item.receipt && (
          <aside className="family-card family-receipt-preview">
            <img
              src={`/api/v1/${path}receipt/?variant=preview&version=${item.receipt.version}`}
              alt="Uložená účtenka tankování"
            />
            <ReaderNotice />
            <button
              type="button"
              className="family-text-button"
              disabled={busy}
              onClick={read}
            >
              <RotateCcw size={16} /> {busy ? "Pracuji…" : "Přečíst znovu"}
            </button>
            {suggestions && (
              <section className="family-suggestions">
                <p role="status">
                  {sourceLabel(scan?.engine)}
                  {options.length
                    ? "Klepnutím přenesete návrh do formuláře."
                    : "Nenašli jsme jednoznačné údaje."}
                </p>
                {options.map((key) => {
                  const value = suggestions[key].value;
                  const label = {
                    date: "Datum",
                    liters: "Litry",
                    total_amount: "Částka",
                    fuel_type: "Palivo",
                    station_code: "Stanice",
                    odometer_km: "Tachometr",
                  }[key];
                  return (
                    <button
                      className="family-secondary"
                      type="button"
                      key={key}
                      disabled={busy}
                      onClick={() => {
                        change(key, value);
                        if (key === "station_code")
                          change(
                            "station_custom_name",
                            suggestions.station_custom_name?.value ?? "",
                          );
                        setApplied(scan!.id);
                      }}
                    >
                      {label} ·{" "}
                      {key === "fuel_type"
                        ? fuelLabel(value)
                        : key === "station_code"
                          ? suggestions.station_custom_name?.value || value
                          : value.replace(".", ",")}
                    </button>
                  );
                })}
              </section>
            )}
          </aside>
        )}
        <form
          className="family-card family-check-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <ReceiptFields
            form={form}
            busy={busy}
            change={change}
            showExtra
            editing
          />
          <ErrorMessage>{error}</ErrorMessage>
          {conflict && (
            <Link className="family-secondary" to={detail}>
              Načíst aktuální záznam bez mých změn
            </Link>
          )}
          {!!warnings.length && (
            <div className="family-warning">
              {warnings.map((w) => (
                <p key={w.code}>{w.message}</p>
              ))}
              <button
                type="button"
                className="family-primary"
                disabled={busy}
                onClick={() => save(true)}
              >
                Rozumím, přesto uložit
              </button>
            </div>
          )}
          <button
            type="submit"
            className="family-primary"
            disabled={busy || conflict}
          >
            <Check size={18} />
            Uložit změny
          </button>
          <Link className="family-text-button" to={detail}>
            Zrušit úpravy
          </Link>
        </form>
      </div>
    </div>
  );
}

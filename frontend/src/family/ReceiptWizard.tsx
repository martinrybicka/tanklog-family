import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  CarFront,
  Check,
  CheckCheck,
  ImagePlus,
  LoaderCircle,
  PencilLine,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { api, ApiError, errorText } from "../lib/api";
import { ErrorMessage, Loading } from "../components/ui";
import type { Refueling } from "../lib/types";
import { decimalText } from "../features/analytics/format";
import { familyCars, today, type Draft } from "./api";

import { ReaderNotice, readerKey, sourceLabel } from "./Reader";
import { OdometerPhoto } from "./OdometerPhoto";
import { ReceiptFields, emptyForm, type Form } from "./ReceiptFields";
export function ReceiptWizard() {
  const [params] = useSearchParams();
  const id = params.get("draft");
  const cars = useQuery({
    queryKey: ["vehicles", "family"],
    queryFn: familyCars,
  });
  const preference = useQuery({
    queryKey: ["family-preference"],
    queryFn: () =>
      api<{ default_vehicle_id: string | null }>("family/settings/"),
  });
  const pending = useQuery({
    queryKey: ["family-draft", id],
    enabled: !!id,
    queryFn: () => api<Draft>(`family/receipts/${id}/`),
  });
  const [selectedVehicle, setVehicle] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [draft, setDraft] = useState<Awaited<
    ReturnType<typeof api<Draft>>
  > | null>(null);
  const [form, setForm] = useState<Form>(emptyForm);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [submitting, setBusy] = useState(false);
  const [meterBusy, setMeterBusy] = useState(false);
  const busy = submitting || meterBusy;
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [warnings, setWarnings] = useState<{ code: string; message: string }[]>(
    [],
  );
  const [saved, setSaved] = useState<Refueling | null>(null);
  const [uploadKey, setUploadKey] = useState(() => crypto.randomUUID());
  const reading = useRef(false);
  const [manualKey] = useState(() => crypto.randomUUID());
  const loaded = useRef<string | null>(null);
  const client = useQueryClient();
  const eligible =
    cars.data?.filter((car) => car.permissions.create_refueling) ?? [];
  const preferred = eligible.find(
    (car) => car.id === preference.data?.data.default_vehicle_id,
  )?.id;
  const vehicle =
    selectedVehicle ||
    preferred ||
    (eligible.length === 1 ? eligible[0].id : "");
  const car = cars.data?.find((car) => car.id === vehicle);

  const apply = useCallback(
    (result: Awaited<ReturnType<typeof api<Draft>>>, retry = false) => {
      setDraft(result);
      setVehicle(result.data.vehicle_id);
      const next = emptyForm();
      for (const key of [
        "date",
        "liters",
        "total_amount",
        "odometer_km",
        "station_code",
        "station_custom_name",
        "fuel_type",
      ] as const) {
        if (result.data.suggestions[key])
          next[key] = String(result.data.suggestions[key].value);
      }
      if (retry) {
        // Nový průchod nesmí zahodit ruční opravy, poznámku ani plnou nádrž.
        for (const key of [
          "date",
          "liters",
          "total_amount",
          "odometer_km",
          "fuel_type",
        ] as const) {
          const original =
            draft?.data.suggestions[key]?.value ??
            (key === "date" ? today() : "");
          if (form[key] !== original || !next[key]) next[key] = form[key];
        }
        if (
          !next.station_code ||
          form.station_code !==
            (draft?.data.suggestions.station_code?.value ?? "") ||
          form.station_custom_name !==
            (draft?.data.suggestions.station_custom_name?.value ?? "")
        ) {
          next.station_code = form.station_code;
          next.station_custom_name = form.station_custom_name;
        }
        next.note = form.note;
        next.is_full_tank = form.is_full_tank;
      }
      setForm(next);
      setWarnings([]);
      setStep(result.data.result_id ? 3 : 2);
    },
    [draft, form],
  );
  useEffect(() => {
    if (pending.data && loaded.current !== pending.data.data.id) {
      loaded.current = pending.data.data.id;
      apply(pending.data);
    }
  }, [pending.data, apply]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (step === 2 && (form.liters || form.total_amount)) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [step, form.liters, form.total_amount]);
  function chooseFile(selected: File | null) {
    setError("");
    if (selected && selected.size > 10 * 1024 ** 2) {
      setError("Účtenka smí mít nejvýše 10 MiB.");
      setFile(null);
      return;
    }
    const key = crypto.randomUUID();
    setFile(selected);
    setUploadKey(key);
    if (selected && vehicle) void read(selected, vehicle, key);
  }
  function change<K extends keyof Form>(name: K, value: Form[K]) {
    setForm((current) => ({ ...current, [name]: value }));
    setWarnings([]);
    setError("");
  }
  async function read(photo: File, vehicleId: string, key: string) {
    if (reading.current) return;
    reading.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const data = new FormData();
      data.set("file", photo);
      data.set("vehicle_id", vehicleId);
      const uploaded = await api<Draft>("family/receipts/", {
        method: "POST",
        body: data,
        headers: { "Idempotency-Key": key },
      });
      setDraft(uploaded);
      void client.invalidateQueries({ queryKey: ["family-drafts"] });
      try {
        apply(
          await api<Draft>(`family/receipts/${uploaded.data.id}/recognize/`, {
            method: "POST",
            body: {},
            etag: uploaded.etag!,
          }),
        );
      } catch (e) {
        apply(uploaded);
        setNotice(
          `Fotka je uložená. Automatické čtení se nepodařilo: ${errorText(e)} Údaje můžete doplnit ručně.`,
        );
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      void client.invalidateQueries({ queryKey: readerKey });
      reading.current = false;
      setBusy(false);
    }
  }
  async function save(confirm = false) {
    if (!vehicle || busy) return;
    setBusy(true);
    setError("");
    try {
      const body = {
        vehicle_id: vehicle,
        date: form.date,
        liters: form.liters.replace(",", "."),
        total_amount: form.total_amount.replace(",", "."),
        odometer_km: form.odometer_km || null,
        is_full_tank: form.is_full_tank,
        station_code: form.station_code,
        station_custom_name:
          form.station_code === "OTHER" ? form.station_custom_name : "",
        fuel_type: form.fuel_type || car?.fuel_type,
        note: form.note,
        ...(confirm
          ? { confirmed_warning_codes: warnings.map((w) => w.code) }
          : {}),
      };
      const result = draft
        ? await api<Refueling>(`family/receipts/${draft.data.id}/complete/`, {
            method: "POST",
            body,
            etag: draft.etag!,
          })
        : await api<Refueling>("refuelings/", {
            method: "POST",
            body,
            headers: { "Idempotency-Key": manualKey },
          });
      setSaved(result.data);
      setStep(3);
      setWarnings([]);
      await Promise.all(
        ["refuelings", "analytics", "family-drafts", "vehicles"].map((key) =>
          client.invalidateQueries({ queryKey: [key] }),
        ),
      );
    } catch (e) {
      setError(errorText(e));
      if (e instanceof ApiError) setWarnings(e.warnings);
    } finally {
      setBusy(false);
    }
  }
  if (cars.isPending || (id && pending.isPending)) return <Loading />;
  const canCreate = !!eligible.length;
  return (
    <div className="family-wizard">
      <Link className="family-back" to="/">
        <ArrowLeft size={17} />
        Zpět domů
      </Link>
      <ol className="family-steps" aria-label="Postup přidání účtenky">
        {["Účtenka", "Kontrola", "Hotovo"].map((label, index) => (
          <li
            key={label}
            className={step >= index + 1 ? "is-current" : ""}
            aria-current={step === index + 1 ? "step" : undefined}
          >
            <span>{step > index + 1 ? <Check size={15} /> : index + 1}</span>
            {label}
          </li>
        ))}
      </ol>
      <ErrorMessage>{cars.error && errorText(cars.error)}</ErrorMessage>
      <ErrorMessage>{pending.error && errorText(pending.error)}</ErrorMessage>
      <ErrorMessage>
        {preference.error && errorText(preference.error)}
      </ErrorMessage>
      {step === 1 && (
        <section className="family-card family-upload">
          <span className="family-large-icon">
            <Camera size={31} />
          </span>
          <h1>Jedna fotka. A máte přehled.</h1>
          <p>
            Vyberte účtenku a nechte nás přečíst údaje.
            <br />
            Před uložením je společně zkontrolujeme.
          </p>
          {!canCreate ? (
            <div className="family-empty">
              <CarFront size={34} />
              <h2>Nejdřív vám připravíme auto</h2>
              <p>
                Požádejte správce o auto s právem přidávat tankování. Pro
                elektřinu a CNG použijte evidenci energie.
              </p>
            </div>
          ) : (
            <>
              {eligible.length > 1 ? (
                <label className="family-field family-vehicle-select">
                  Pro které auto?
                  <select
                    disabled={busy}
                    value={vehicle}
                    onChange={(e) => {
                      const next = e.target.value;
                      setVehicle(next);
                      if (file && next && next !== vehicle) {
                        const key = crypto.randomUUID();
                        setUploadKey(key);
                        void read(file, next, key);
                      }
                    }}
                    required
                  >
                    <option value="">Vyberte auto</option>
                    {eligible.map((car) => (
                      <option value={car.id} key={car.id}>
                        {car.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div className="family-selected-car">
                  <CarFront size={21} />
                  <span>{eligible[0].name}</span>
                  <Check size={16} />
                </div>
              )}
              <label className={`family-dropzone ${file ? "has-file" : ""}`}>
                <input
                  type="file"
                  accept="image/jpeg,image/png"
                  capture="environment"
                  disabled={busy}
                  aria-label="Vyfotit účtenku JPG nebo PNG nejvýše 10 MB"
                  onChange={(e) => chooseFile(e.target.files?.[0] ?? null)}
                />
                <span>
                  <ImagePlus size={32} />
                </span>
                <strong>{file ? file.name : "Vyfotit účtenku"}</strong>
                <small>
                  JPG nebo PNG · po výběru se účtenka načte automaticky
                </small>
              </label>
              <label className="family-file-library">
                <ImagePlus size={16} />
                <span>Nebo vybrat fotku ze zařízení</span>
                <input
                  type="file"
                  accept="image/jpeg,image/png"
                  aria-label="Vybrat fotku ze zařízení"
                  disabled={busy}
                  onChange={(e) => chooseFile(e.target.files?.[0] ?? null)}
                />
              </label>
              <ErrorMessage>{error}</ErrorMessage>
              <button
                className="family-primary"
                disabled={busy || !file || !vehicle}
                onClick={() => {
                  if (file && vehicle) void read(file, vehicle, uploadKey);
                }}
              >
                {busy ? (
                  <LoaderCircle className="spin" size={20} />
                ) : (
                  <Sparkles size={20} />
                )}{" "}
                {busy ? "Čtu vaši účtenku…" : "Přečíst účtenku"}
                {!busy && <ArrowRight size={18} />}
              </button>
              <button
                className="family-text-button"
                disabled={busy || !vehicle || !!file}
                onClick={() => {
                  setStep(2);
                  setNotice("");
                }}
              >
                <PencilLine size={17} />
                Nemám účtenku, doplním ručně
              </button>
            </>
          )}
          <div className="family-private-note">
            <ShieldCheck size={15} />
            <ReaderNotice />
          </div>
        </section>
      )}
      {step === 2 && (
        <>
          <div className="family-review-heading">
            <span className="family-eyebrow">POSLEDNÍ DROBNOST</span>
            <h1>Vypadá všechno správně?</h1>
            <p>
              {draft
                ? "Přečtené údaje jsou návrh. Zkontrolujte je podle účtenky."
                : "Stačí datum, litry a zaplacená částka."}
            </p>
          </div>
          <div
            className={`family-review-grid ${!draft ? "without-photo" : ""}`}
          >
            {draft && (
              <aside className="family-card family-receipt-preview">
                <div>
                  <ReceiptTextIcon />
                  Vaše účtenka
                </div>
                <img
                  src={draft.data.preview_url}
                  alt="Náhled vaší nahrané účtenky"
                />
                <small>Originál zůstane uložený spolu s tankováním.</small>
                <ReaderNotice />
                <button
                  className="family-text-button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setError("");
                    try {
                      apply(
                        await api<Draft>(
                          `family/receipts/${draft.data.id}/recognize/`,
                          { method: "POST", body: {}, etag: draft.etag! },
                        ),
                        true,
                      );
                      setNotice("");
                    } catch (e) {
                      setError(errorText(e));
                    } finally {
                      void client.invalidateQueries({ queryKey: readerKey });
                      setBusy(false);
                    }
                  }}
                >
                  <RotateCcw size={16} />
                  Přečíst znovu
                </button>
              </aside>
            )}
            <form
              className="family-card family-check-form"
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
            >
              <div className="family-selected-car">
                <CarFront size={21} />
                <span>{car?.name ?? "Vybrané auto"}</span>
                <Check size={16} />
              </div>
              {notice && (
                <p className="family-notice" role="status">
                  {notice}
                </p>
              )}
              {draft && !notice && (
                <p className="family-scan-status" role="status">
                  <Sparkles size={16} />
                  {sourceLabel(draft.data.engine)}
                  {Number(draft.data.suggestions.liters?.confidence) <= 35
                    ? "Množství není dobře čitelné. Před uložením pečlivě zkontrolujte litry podle účtenky."
                    : Object.keys(draft.data.suggestions).length
                      ? "Zkontrolujte předvyplněné návrhy a doplňte chybějící údaje."
                      : "Z fotky se nepodařilo přečíst údaje. Zkuste ji přečíst znovu nebo vyplňte údaje ručně."}
                </p>
              )}
              <ReceiptFields
                form={form}
                meter={
                  <OdometerPhoto
                    vehicle={vehicle}
                    value={form.odometer_km}
                    change={(km) => change("odometer_km", km)}
                    busy={busy}
                    reading={meterBusy}
                    onReading={setMeterBusy}
                  />
                }
                busy={busy}
                change={change}
                showExtra={
                  !!(
                    draft?.data.suggestions.fuel_type ||
                    draft?.data.suggestions.station_code
                  )
                }
              />
              <ErrorMessage>{error}</ErrorMessage>
              {warnings.length > 0 && (
                <div className="family-warning">
                  <strong>Ještě prosím zkontrolujte</strong>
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
                    <Check size={18} />
                  </button>
                </div>
              )}
              <button
                className="family-primary"
                type="submit"
                disabled={busy || !vehicle}
              >
                {busy ? (
                  <LoaderCircle className="spin" size={19} />
                ) : (
                  <CheckCheck size={20} />
                )}{" "}
                {meterBusy
                  ? "Čekám na tachometr…"
                  : busy
                    ? "Ukládání…"
                    : "Potvrdit a uložit"}
              </button>
              <p className="family-form-hint">
                Částku z účtenky zachováme přesně tak, jak ji zadáte.
              </p>
            </form>
          </div>
        </>
      )}
      {step === 3 && (
        <section className="family-card family-success">
          <span>
            <CheckCheck size={42} />
          </span>
          <span className="family-eyebrow">O JEDNU STAROST MÉNĚ</span>
          <h1>Hotovo. Šťastnou cestu!</h1>
          <p>
            Tankování{draft ? " i účtenka jsou uložené" : " je uložené"} a
            najdete je v historii.
          </p>
          {saved && (
            <div className="family-success-amount">
              {decimalText(saved.total_amount)} <small>Kč</small>
            </div>
          )}
          <Link className="family-primary" to="/">
            Zpět domů
            <ArrowRight size={18} />
          </Link>
          <Link
            className="family-text-button"
            to={`/historie/${saved?.id || draft?.data.result_id || ""}`}
          >
            Prohlédnout tankování
          </Link>
        </section>
      )}
      {step !== 3 && (
        <Link to="/" className="family-wizard-close">
          <X size={15} />
          Dokončit později{draft ? " — fotka už je uložená" : ""}
        </Link>
      )}
    </div>
  );
}
function ReceiptTextIcon() {
  return <Camera size={17} />;
}

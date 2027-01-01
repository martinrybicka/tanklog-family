import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Droplets,
  ReceiptText,
  Wallet,
} from "lucide-react";
import { ErrorMessage, Modal } from "../components/ui";
import { api, errorText } from "../lib/api";
import { decimalText } from "../features/analytics/format";
import { today } from "./api";

const labels = Array.from({ length: 12 }, (_, i) => {
  const title = new Intl.DateTimeFormat("cs-CZ", {
    month: "long",
    timeZone: "UTC",
  }).format(Date.UTC(2024, i, 1));
  return title.charAt(0).toUpperCase() + title.slice(1);
});

function shift(month: string, direction: number) {
  const date = new Date(month + "-01T12:00:00Z");
  date.setUTCMonth(date.getUTCMonth() + direction);
  return date.toISOString().slice(0, 7);
}

function MonthPicker({
  current,
  month,
  change,
}: {
  current: string;
  month: string;
  change: (month: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [year, setYear] = useState(month.slice(0, 4));
  const limit = Number(current.slice(0, 4));
  const valid = Number(year) >= 1 && Number(year) <= limit;
  const title = labels[Number(month.slice(5)) - 1] + " " + month.slice(0, 4);
  return (
    <>
      <div className="family-month-controls">
        <button
          type="button"
          aria-label="Předchozí měsíc"
          disabled={month === "0001-01"}
          onClick={() => change(shift(month, -1))}
        >
          <ChevronLeft size={18} />
        </button>
        <button
          type="button"
          aria-label={"Vybrat měsíc, " + title}
          aria-haspopup="dialog"
          onClick={() => {
            setYear(month.slice(0, 4));
            setOpen(true);
          }}
        >
          <CalendarDays size={16} />
          <span>{title}</span>
        </button>
        <button
          type="button"
          aria-label="Následující měsíc"
          disabled={month >= current}
          onClick={() => change(shift(month, 1))}
        >
          <ChevronRight size={18} />
        </button>
      </div>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Vybrat měsíc"
        description="Zvolte rok a měsíc pro souhrn tankování."
      >
        <div className="family-year">
          <button
            type="button"
            aria-label="Předchozí rok"
            disabled={!valid || Number(year) <= 1}
            onClick={() => setYear(String(Number(year) - 1))}
          >
            <ChevronLeft size={18} />
          </button>
          <input
            aria-label="Rok přehledu"
            inputMode="numeric"
            value={year}
            maxLength={4}
            aria-invalid={!valid}
            onChange={(e) => setYear(e.target.value.replace(/[^0-9]/g, ""))}
          />
          <button
            type="button"
            aria-label="Následující rok"
            disabled={!valid || Number(year) >= limit}
            onClick={() => setYear(String(Number(year) + 1))}
          >
            <ChevronRight size={18} />
          </button>
        </div>
        {!valid && <p role="status">Zadejte rok od 1 do {limit}.</p>}
        <div className="family-month-grid">
          {labels.map((label, i) => {
            const target =
              year.padStart(4, "0") + "-" + String(i + 1).padStart(2, "0");
            return (
              <button
                type="button"
                key={label}
                aria-pressed={month === target}
                disabled={!valid || target > current}
                onClick={() => {
                  change(target);
                  setOpen(false);
                }}
              >
                {label}
              </button>
            );
          })}
        </div>
      </Modal>
    </>
  );
}

export function MonthSummary({
  current = today().slice(0, 7),
}: {
  current?: string;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const month = selected ?? current;
  function change(next: string) {
    setSelected(next === current ? null : next);
  }
  const summary = useQuery({
    queryKey: ["analytics", "family-month", month],
    queryFn: () =>
      api<{ purchases: { amount: string; count: number; liters: string } }>(
        `dashboard/?period=month&anchor_date=${month}-01`,
      ),
  });

  return (
    <>
      <div className="family-section-heading family-month-heading">
        <h2>
          {month === current ? "Tenhle měsíc v kostce" : "Měsíc v kostce"}
        </h2>
        {month !== current && (
          <button
            type="button"
            className="family-month-reset"
            onClick={() => change(current)}
          >
            Tento měsíc
          </button>
        )}
        <MonthPicker current={current} month={month} change={change} />
      </div>
      <ErrorMessage>{summary.error && errorText(summary.error)}</ErrorMessage>
      <div
        className="family-stats"
        aria-live="polite"
        aria-busy={summary.isFetching}
      >
        {[
          {
            icon: Wallet,
            label: "Zaplaceno za palivo",
            value: summary.data
              ? `${decimalText(summary.data.data.purchases.amount, 0)} Kč`
              : "—",
            tone: "violet",
          },
          {
            icon: ReceiptText,
            label: "Uložená tankování",
            value: summary.data
              ? String(summary.data.data.purchases.count)
              : "—",
            tone: "blue",
          },
          {
            icon: Droplets,
            label: "Natankováno",
            value: summary.data
              ? `${decimalText(summary.data.data.purchases.liters, 1)} l`
              : "—",
            tone: "mint",
          },
        ].map(({ icon: Icon, label, value, tone }) => (
          <section className="family-stat" key={label}>
            <span className={`family-stat-icon ${tone}`}>
              <Icon size={24} />
            </span>
            <div>
              <span>{label}</span>
              <strong>{value}</strong>
            </div>
          </section>
        ))}
      </div>
    </>
  );
}

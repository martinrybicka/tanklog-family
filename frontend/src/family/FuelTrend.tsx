import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  CarFront,
  ChevronLeft,
  ChevronRight,
  ChartNoAxesCombined,
  CalendarDays,
  Droplets,
  Route,
} from "lucide-react";
import { Link } from "react-router-dom";
import { ErrorMessage, Loading } from "../components/ui";
import {
  dateText,
  decimalText,
  reasonText,
} from "../features/analytics/format";
import { api, errorText } from "../lib/api";
import type { Vehicle } from "../lib/types";
import { fuelLabel } from "./api";
import "./trend.css";

type Point = {
  start_date: string | null;
  end_date: string;
  end_id: string;
  fuel_type: string;
  liters: string;
  distance_km: number | null;
  days: number | null;
  consumption_l_100km?: string;
  purchased_l_100km?: string | null;
};
type Series = { purchases: Point[]; measurements: Point[]; reasons: string[] };
type Mode = "measurements" | "purchases" | "liters";
const valueOf = (point: Point, mode: Mode) =>
  mode === "liters"
    ? point.liters
    : mode === "measurements"
      ? point.consumption_l_100km
      : point.purchased_l_100km;
const time = (day: string) => Date.parse(day + "T00:00:00Z");
const days = (n: number | null) =>
  n === null
    ? "—"
    : n === 0
      ? "Tentýž den"
      : n === 1
        ? "1 den"
        : n < 5
          ? `${n} dny`
          : `${n} dní`;

export function FuelTrend({
  cars,
  recentId,
}: {
  cars: Vehicle[];
  recentId?: string;
}) {
  const [choice, choose] = useState("");
  const preference = useQuery({
    queryKey: ["family-preference"],
    queryFn: () =>
      api<{ default_vehicle_id: string | null }>("family/settings/"),
  });
  const car =
    [choice, preference.data?.data.default_vehicle_id, recentId]
      .map((id) => cars.find((v) => v.id === id))
      .find(Boolean) ?? cars[0];
  const query = useQuery({
    queryKey: ["analytics", "fuel-trend", car.id],
    queryFn: () => api<Series>(`vehicles/${car.id}/fuel-trend/`),
  });
  return (
    <section className="family-card trend" aria-label="Vývoj spotřeby">
      <div className="family-section-heading">
        <h2>
          <ChartNoAxesCombined size={21} /> Vývoj spotřeby
        </h2>
        <label className="family-history-filter">
          <CarFront size={17} />
          {cars.length > 1 ? (
            <select
              aria-label="Auto pro graf spotřeby"
              value={car.id}
              onChange={(event) => choose(event.target.value)}
            >
              {cars.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          ) : (
            car.name
          )}
        </label>
      </div>
      {query.isPending ? (
        <Loading />
      ) : query.error ? (
        <ErrorMessage>{errorText(query.error)}</ErrorMessage>
      ) : query.data.data.purchases.length ? (
        <TrendBody key={car.id} data={query.data.data} />
      ) : (
        <p className="family-note">
          Po prvním tankování se tu zobrazí natankované litry. Pro spotřebu
          zapište tachometr při každém tankování do plné.
        </p>
      )}
    </section>
  );
}

function TrendBody({ data }: { data: Series }) {
  const hasRatio = data.purchases.some((p) => p.purchased_l_100km != null);
  const [selection, select] = useState<Mode | null>(null);
  const mode =
    selection ??
    (data.measurements.length
      ? "measurements"
      : hasRatio
        ? "purchases"
        : "liters");
  const points = mode === "measurements" ? data.measurements : data.purchases;
  const fault = data.reasons.find((reason) =>
    [
      "UNSUPPORTED_UNIT",
      "UNSUPPORTED_MULTI_TANK",
      "BELOW_INITIAL_ODOMETER",
      "ODOMETER_DECREASE",
      "HISTORY_GAP",
      "MIXED_FUEL",
      "ZERO_DISTANCE",
    ].includes(reason),
  );
  return (
    <>
      <div className="trend-modes" role="group" aria-label="Zobrazená veličina">
        {(
          [
            ["measurements", "Spotřeba"],
            ["purchases", "Nákup na 100 km"],
            ["liters", "Litry"],
          ] as const
        ).map(([key, title]) => (
          <button
            type="button"
            key={key}
            aria-pressed={mode === key}
            onClick={() => select(key)}
          >
            {title}
          </button>
        ))}
      </div>
      {points.length && points.some((p) => valueOf(p, mode) != null) ? (
        <Chart key={mode} points={points} mode={mode} />
      ) : null}
      <p className="trend-hint">
        {mode === "purchases" &&
          (hasRatio
            ? "Nakoupené litry na 100 km od předchozího tankování. Při částečném tankování se údaj může lišit od spotřeby. "
            : "Pro přepočet na 100 km zapište při dvou po sobě jdoucích tankováních stav tachometru. ")}
        {mode === "measurements" &&
          points.length > 0 &&
          "Od plné do plné včetně všech částečných tankování mezi nimi. "}
        {mode === "liters" && "Každý bod ukazuje litry na jedné účtence. "}
        {!data.measurements.length &&
          !fault &&
          "Pro měřenou spotřebu potřebujete dvě tankování do plné se stavem tachometru."}
        {fault && reasonText(fault)}
      </p>
    </>
  );
}

function Chart({ points, mode }: { points: Point[]; mode: Mode }) {
  const id = useId();
  const [cursor, setCursor] = useState<string | null>(null);
  const current = points.find((p) => p.end_id === cursor) ?? points.at(-1)!;
  const index = points.indexOf(current);
  const values = points.map((p) => valueOf(p, mode));
  const unit = mode === "liters" ? "l" : "l/100 km";
  const high = Math.max(1, ...values.map((v) => Number(v ?? 0)));
  const top = Math.ceil(high * 1.1);
  // Časová osa zachová rozestupy mezi dny. Stejný den rozliší pořadí nákupů.
  const stamps = points.map((p) => time(p.end_date));
  const start = stamps[0],
    span = stamps.at(-1)! - start;
  const coords = points.map((point, i) => {
    const x =
      points.length === 1
        ? 50
        : span
          ? 3 +
            94 *
              ((0.8 * (stamps[i] - start)) / span +
                (0.2 * i) / (points.length - 1))
          : 3 + (94 * i) / (points.length - 1);
    const y = values[i] == null ? null : 100 - (Number(values[i]) / top) * 100;
    return { x, y, point };
  });
  const segments: string[][] = [];
  coords.forEach(({ x, y, point }, i) => {
    if (y === null) return;
    const prev = coords[i - 1];
    if (
      !prev ||
      prev.y === null ||
      prev.point.fuel_type !== point.fuel_type ||
      (mode === "measurements" && point.start_date !== prev.point.end_date)
    )
      segments.push([]);
    segments.at(-1)!.push(`${x},${y}`);
  });
  return (
    <div className="trend-body">
      <div className="trend-chart">
        <div className="trend-scale" aria-hidden="true">
          <span>{top}</span>
          <span>{String(top / 2).replace(".", ",")}</span>
          <span>0</span>
        </div>
        <div
          className="trend-plot"
          role="group"
          aria-label={`Průběh v čase, ${unit}`}
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
          >
            <defs>
              <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
                <stop stopColor="currentColor" stopOpacity=".24" />
                <stop
                  offset="100%"
                  stopColor="currentColor"
                  stopOpacity=".015"
                />
              </linearGradient>
            </defs>
            {segments.map((segment) => (
              <g key={segment[0]}>
                <polygon
                  points={`${segment[0].split(",")[0]},100 ${segment.join(" ")} ${segment.at(-1)!.split(",")[0]},100`}
                  fill={`url(#${id})`}
                />
                <polyline
                  points={segment.join(" ")}
                  vectorEffect="non-scaling-stroke"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3"
                  strokeLinejoin="round"
                />
              </g>
            ))}
          </svg>
          <span
            className="trend-guide"
            style={{ left: coords[index].x + "%" }}
          />
          {coords.map(
            ({ x, y, point }, i) =>
              y !== null && (
                <button
                  type="button"
                  className="trend-dot"
                  key={point.end_id}
                  style={{ left: x + "%", top: y + "%" }}
                  aria-pressed={i === index}
                  aria-label={`${dateText(point.end_date)}, ${decimalText(values[i]!)} ${unit}`}
                  onClick={() => setCursor(point.end_id)}
                />
              ),
          )}
          <div className="trend-dates" aria-hidden="true">
            <span>{dateText(points[0].end_date)}</span>
            {span > 0 && <span>{dateText(points.at(-1)!.end_date)}</span>}
          </div>
        </div>
      </div>
      <div className="trend-detail" aria-live="polite">
        <div className="trend-controls">
          <button
            type="button"
            aria-label="Předchozí bod"
            disabled={index === 0}
            onClick={() => setCursor(points[index - 1].end_id)}
          >
            <ChevronLeft size={18} />
          </button>
          <span>
            {current.start_date && dateText(current.start_date) + " – "}
            {dateText(current.end_date)}
          </span>
          <button
            type="button"
            aria-label="Další bod"
            disabled={index === points.length - 1}
            onClick={() => setCursor(points[index + 1].end_id)}
          >
            <ChevronRight size={18} />
          </button>
        </div>
        <strong>
          {values[index] != null ? (
            <>
              {decimalText(values[index]!)} <small>{unit}</small>
            </>
          ) : (
            <small>Bez přepočtu</small>
          )}
        </strong>
        <div className="trend-metrics">
          <span>
            <Droplets size={16} /> {decimalText(current.liters)} l
          </span>
          <span>
            <Route size={16} />{" "}
            {current.distance_km != null
              ? current.distance_km.toLocaleString("cs-CZ") + " km"
              : "—"}
          </span>
          <span>
            <CalendarDays size={16} /> {days(current.days)}
          </span>
        </div>
        <Link to={`/historie/${current.end_id}`}>
          {fuelLabel(current.fuel_type)} · Detail tankování{" "}
          <ArrowRight size={15} />
        </Link>
      </div>
    </div>
  );
}
